package server

import (
	"bytes"
	"database/sql"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"filetrans-backend/internal/security"
	"filetrans-backend/internal/store"
)

func TestPublicMultipartFixedLengthListener(t *testing.T) {
	// Exercise production Fiber configuration, not app.Test's body fallback.
	fallback := testMultipartBodyFallback
	testMultipartBodyFallback = nil
	defer func() { testMultipartBodyFallback = fallback }()
	root := t.TempDir()
	cfg := testConfig(root)
	st, err := store.Open(filepath.Join(t.TempDir(), "listener.db"), 100)
	if err != nil {
		t.Fatal(err)
	}
	runtime, err := NewRuntimeWithOptions(cfg, st, "", Options{DevFrontendPort: 5173})
	if err != nil {
		st.DB.Close()
		t.Fatal(err)
	}
	base, done := startRuntimeListener(t, runtime)
	defer func() {
		if err := runtime.Shutdown(); err != nil {
			t.Error(err)
		}
		if err := <-done; err != nil {
			t.Error(err)
		}
	}()
	client := &http.Client{Timeout: 8 * time.Second}
	defer client.CloseIdleConnections()
	for _, size := range []string{"small", "large"} {
		t.Run(size, func(t *testing.T) {
			token := store.Token{Hash: security.HashToken(size), Type: "upload", DirID: "default", MaxUses: 1,
				ResourceFingerprint: testResourceFingerprint(t, cfg, "default"), ExpiresAt: sqlNullTime(time.Now().Add(time.Hour))}
			if err := st.CreateToken(&token); err != nil {
				t.Fatal(err)
			}
			name := size + ".txt"
			payload := []byte("File Transit Desk · 你好\n")
			if size == "large" {
				payload = bytes.Repeat(payload, 32*1024)
			}
			prefix := "--fixture\r\nContent-Disposition: form-data; name=\"file\"; filename=\"" + name + "\"\r\nContent-Type: text/plain\r\n\r\n"
			body := append(append([]byte(prefix), payload...), "\r\n--fixture--\r\n"...)
			req, err := http.NewRequest("POST", base+"/t/"+size+"/upload", bytes.NewReader(body))
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("Content-Type", "multipart/form-data; boundary=fixture")
			var resp *http.Response
			if size == "large" {
				// Keep Content-Length, but withhold the tail until the server has
				// admitted the file. A whole-body parser cannot reach this point.
				r, w := io.Pipe()
				defer w.Close()
				req.Body = r
				requestDone := make(chan struct{})
				go func() {
					defer close(requestDone)
					resp, err = client.Do(req)
				}()
				const split = 128 << 10
				if _, writeErr := w.Write(body[:split]); writeErr != nil {
					t.Fatal(writeErr)
				}
				waitForRegisteredUpload(t, runtime.server, name)
				if _, writeErr := w.Write(body[split:]); writeErr != nil {
					t.Fatal(writeErr)
				}
				w.Close()
				<-requestDone
			} else {
				resp, err = client.Do(req)
			}
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			response, err := io.ReadAll(resp.Body)
			if err != nil || resp.StatusCode != http.StatusOK {
				t.Fatalf("Content-Length=%d: HTTP %d %s (read error: %v)", req.ContentLength, resp.StatusCode, response, err)
			}
			data, err := os.ReadFile(filepath.Join(root, name))
			if err != nil || !bytes.Equal(data, payload) {
				t.Fatalf("stored file size=%d, want %d, err=%v", len(data), len(payload), err)
			}
			current, err := st.TokenByID(token.ID)
			if err != nil || current.Uses != 1 || current.UploadedBytes != int64(len(payload)) {
				t.Fatalf("uses=%d, uploaded=%d, err=%v", current.Uses, current.UploadedBytes, err)
			}
		})
	}
}

func TestPublicMultipartFixedTargetAndCommitAuthorization(t *testing.T) {
	for _, action := range []string{"path", "dirId", "revoke", "delete", "retarget", "expire"} {
		t.Run(action, func(t *testing.T) {
			s, app, st, root, _ := newTransferGateTestServer(t)
			token := store.Token{Hash: security.HashToken("form-share"), Type: "upload", DirID: "default", Path: "allowed",
				ResourceFingerprint: testResourceFingerprint(t, s.cfg(), "default"), MaxUses: 1, ExpiresAt: sqlNullTime(time.Now().Add(time.Hour))}
			if err := st.CreateToken(&token); err != nil {
				t.Fatal(err)
			}
			var body bytes.Buffer
			w := multipart.NewWriter(&body)
			if action == "dirId" {
				if err := w.WriteField("dirId", "other"); err != nil {
					t.Fatal(err)
				}
			}
			if err := w.WriteField("path", "sibling"); err != nil {
				t.Fatal(err)
			}
			names := []string{"one.txt", "two.txt"}
			for _, name := range names {
				part, err := w.CreateFormFile("files", name)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := part.Write([]byte("hello")); err != nil {
					t.Fatal(err)
				}
			}
			if err := w.Close(); err != nil {
				t.Fatal(err)
			}
			// Change authorization between files, after quota admission. The
			// second commit must recheck, and refusal must clean up the first.
			checks := 0
			var hookErr error
			s.beforeUploadFinalCommit = func() {
				checks++
				if checks != 2 {
					return
				}
				id := strconv.FormatInt(token.ID, 10)
				switch action {
				case "revoke":
					hookErr = st.RevokeTokenAndLeases(id)
				case "delete":
					hookErr = st.DeleteTokenAndLeases(id)
				case "retarget":
					_, hookErr = st.DB.Exec(`UPDATE tokens SET path='other' WHERE id=?`, token.ID)
				case "expire":
					_, hookErr = st.DB.Exec(`UPDATE tokens SET expires_at=? WHERE id=?`, time.Now().Add(-time.Hour), token.ID)
					if hookErr == nil {
						hookErr = st.DeleteExpiredTokens(time.Now())
					}
				}
			}
			req := httptest.NewRequest("POST", "/t/form-share/upload", &body)
			req.Header.Set("Content-Type", w.FormDataContentType())
			resp, err := app.Test(req, 5000)
			if err != nil {
				t.Fatal(err)
			}
			resp.Body.Close()
			wantStatus, uses, size := 200, 1, int64(10)
			if action == "revoke" || action == "delete" || action == "retarget" {
				wantStatus, uses, size = 403, 0, 0
			}
			if hookErr != nil || checks != 2 || resp.StatusCode != wantStatus {
				t.Fatalf("checks=%d, status=%d, hook error=%v", checks, resp.StatusCode, hookErr)
			}
			if _, err := os.Stat(filepath.Join(root, "sibling")); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("form changed target: %v", err)
			}
			for _, name := range names {
				data, err := os.ReadFile(filepath.Join(root, "allowed", name))
				if wantStatus == 200 && (err != nil || string(data) != "hello") || wantStatus == 403 && !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("unexpected %s: %q, %v", name, data, err)
				}
			}
			assertNoUploadTempFiles(t, filepath.Join(root, "allowed"))
			current, err := st.TokenByID(token.ID)
			if action == "delete" {
				if !errors.Is(err, sql.ErrNoRows) {
					t.Fatalf("deleted token unexpectedly present: %v", err)
				}
			} else if err != nil || current.Uses != uses || current.UploadedBytes != size {
				t.Fatalf("incorrect quota: uses=%d bytes=%d err=%v", current.Uses, current.UploadedBytes, err)
			}
			if action == "expire" {
				if err := st.DeleteExpiredTokens(time.Now()); err != nil {
					t.Fatal(err)
				}
				if _, err := st.TokenByID(token.ID); !errors.Is(err, sql.ErrNoRows) {
					t.Fatalf("reservation still pins expired token: %v", err)
				}
			}
		})
	}
}
