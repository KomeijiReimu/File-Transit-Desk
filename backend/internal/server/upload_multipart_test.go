package server

import (
	"bytes"
	"database/sql"
	"errors"
	"mime/multipart"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"filetrans-backend/internal/security"
	"filetrans-backend/internal/store"
)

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
