package server

import (
	"bytes"
	"fmt"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"filetrans-backend/internal/security"
	"filetrans-backend/internal/store"
)

func TestMultipartRollbackOnlyRemovesOwnPublications(t *testing.T) {
	for _, tc := range []struct {
		change string
		quota  bool
	}{
		{"unchanged", false}, {"replace", false}, {"edit", false},
		{"leaf-link", false}, {"parent-link", false},
		{"unchanged", true}, {"replace", true}, {"unknown", true},
	} {
		t.Run(fmt.Sprintf("%s/quota=%t", tc.change, tc.quota), func(t *testing.T) {
			if runtime.GOOS == "windows" && (tc.change == "leaf-link" || tc.change == "parent-link") {
				t.Skip("creating symlinks requires extra privileges")
			}
			s, app, st, root, _ := newTransferGateTestServer(t)
			token := store.Token{Hash: security.HashToken("rollback"), Type: "upload", DirID: "default", Path: "allowed",
				ResourceFingerprint: testResourceFingerprint(t, s.cfg(), "default"), MaxUses: 1, ExpiresAt: sqlNullTime(time.Now().Add(time.Hour))}
			if err := st.CreateToken(&token); err != nil {
				t.Fatal(err)
			}
			if tc.quota {
				// Reject only the post-publication byte adjustment. Reservation
				// and release also change uses, and must both succeed.
				_, err := st.DB.Exec(`CREATE TRIGGER reject_adjustment BEFORE UPDATE OF uploaded_bytes ON tokens
					WHEN OLD.uses=NEW.uses AND OLD.uploaded_bytes>NEW.uploaded_bytes
					BEGIN SELECT RAISE(ABORT, 'adjustment failed'); END`)
				if err != nil {
					t.Fatal(err)
				}
			}
			var body bytes.Buffer
			writer := multipart.NewWriter(&body)
			for _, name := range []string{"one.txt", "two.txt"} {
				part, err := writer.CreateFormFile("files", name)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := part.Write([]byte("first")); err != nil {
					t.Fatal(err)
				}
			}
			if err := writer.Close(); err != nil {
				t.Fatal(err)
			}
			dir := filepath.Join(root, "allowed")
			first, moved := filepath.Join(dir, "one.txt"), filepath.Join(root, "moved")
			var hookErr error
			checks := 0
			s.beforeUploadFinalCommit = func() {
				checks++
				if checks == 1 && tc.change == "unknown" {
					// Invalidate the pre-publication metadata without changing
					// the contents. This must not prevent the file being saved.
					hookErr = fmt.Errorf("missing staging file")
					for path := range s.transfers.activeTempPaths() {
						old := time.Unix(1234567890, 0)
						hookErr = os.Chtimes(path, old, old)
					}
				}
				if checks != 2 || hookErr != nil {
					return
				}
				hookErr = changeFirstPublication(first, moved, tc.change)
				if hookErr == nil && !tc.quota {
					hookErr = st.RevokeTokenAndLeases(strconv.FormatInt(token.ID, 10))
				}
			}
			req := httptest.NewRequest(http.MethodPost, "/t/rollback/upload", &body)
			req.Header.Set("Content-Type", writer.FormDataContentType())
			resp, err := app.Test(req, 5000)
			if err != nil {
				t.Fatal(err)
			}
			var result map[string]string
			decodeJSON(t, resp, &result)
			want := http.StatusForbidden
			if tc.quota {
				want = http.StatusInternalServerError
			}
			uncertain := tc.change != "unchanged"
			if uncertain {
				want = http.StatusConflict
				if result["code"] != "upload_rollback_uncertain" || result["error"] != "部分文件可能已保存，请先核对收件目录。" {
					t.Fatalf("missing rollback warning: %v", result)
				}
			} else if result["code"] == "upload_rollback_uncertain" {
				t.Fatalf("unexpected rollback warning: %v", result)
			}
			if resp.StatusCode != want || checks != 2 || hookErr != nil {
				t.Fatalf("status=%d want=%d commits=%d hook error=%v", resp.StatusCode, want, checks, hookErr)
			}
			if _, err := os.Lstat(filepath.Join(dir, "two.txt")); !os.IsNotExist(err) {
				t.Fatalf("second file survived failure: %v", err)
			}
			switch tc.change {
			case "unchanged":
				if _, err := os.Lstat(first); !os.IsNotExist(err) {
					t.Fatalf("normal rollback left a publication: %v", err)
				}
			case "replace", "edit":
				if data, err := os.ReadFile(first); err != nil || string(data) != "other" {
					t.Fatalf("lost user data: %q, %v", data, err)
				}
			case "unknown":
				if data, err := os.ReadFile(first); err != nil || string(data) != "first" {
					t.Fatalf("deleted unverified publication: %q, %v", data, err)
				}
			case "leaf-link", "parent-link":
				link := first
				if tc.change == "parent-link" {
					link = dir
				}
				if target, err := os.Readlink(link); err != nil || target != moved {
					t.Fatalf("link was changed: %q %v", target, err)
				}
				if data, err := os.ReadFile(first); err != nil || string(data) != "first" {
					t.Fatalf("followed a redirected path: %q, %v", data, err)
				}
			}
			if tc.change == "replace" {
				if data, err := os.ReadFile(moved); err != nil || string(data) != "first" {
					t.Fatalf("moved file was changed: %q, %v", data, err)
				}
			}
			assertNoUploadTempFiles(t, dir)
			wantUses, wantBytes := 0, int64(0)
			if uncertain {
				wantUses, wantBytes = 1, req.ContentLength
			}
			current, err := st.TokenByID(token.ID)
			if err != nil || current.Uses != wantUses || current.UploadedBytes != wantBytes {
				t.Fatalf("uses=%d bytes=%d, want %d/%d: %v", current.Uses, current.UploadedBytes, wantUses, wantBytes, err)
			}
			logs, err := st.AuditLogs(20)
			if err != nil {
				t.Fatal(err)
			}
			var retained bool
			for _, entry := range logs {
				if entry.Action == "token_upload_failed" && strings.Contains(entry.Detail, "保留本次用量") {
					retained = true
					if strings.Contains(entry.Detail, root) || strings.Contains(entry.Detail, "allowed") || strings.Contains(entry.Detail, "one.txt") {
						t.Fatalf("rollback audit exposed a path: %q", entry.Detail)
					}
				}
			}
			if retained != uncertain {
				t.Fatalf("audit retained=%v want=%v", retained, uncertain)
			}
		})
	}
}

func changeFirstPublication(first, moved, change string) error {
	info, err := os.Lstat(first)
	if err != nil {
		return err
	}
	switch change {
	case "replace", "leaf-link":
		if err := os.Rename(first, moved); err != nil {
			return err
		}
		if change == "leaf-link" {
			return os.Symlink(moved, first)
		}
		if err := os.WriteFile(first, []byte("other"), 0600); err != nil {
			return err
		}
		return os.Chtimes(first, info.ModTime(), info.ModTime())
	case "edit":
		file, err := openUploadGuard(first)
		if err != nil {
			return err
		}
		defer file.Close()
		before := uploadChangeStamp(file)
		if err := os.WriteFile(first, []byte("other"), 0600); err != nil {
			return err
		}
		if err := os.Chtimes(first, info.ModTime(), info.ModTime()); err != nil {
			return err
		}
		// On coarse clocks the edit can share the publication's ctime.
		// Give that case a distinct mtime instead of depending on a sleep.
		if uploadChangeStamp(file) == before {
			old := info.ModTime().Add(-time.Hour)
			return os.Chtimes(first, old, old)
		}
	case "parent-link":
		dir := filepath.Dir(first)
		if err := os.Rename(dir, moved); err != nil {
			return err
		}
		return os.Symlink(moved, dir)
	}
	return nil
}

func TestMultipartLeaseUncertainCommitForbidsReplay(t *testing.T) {
	s, app, st, _, _ := newTransferGateTestServer(t)
	if err := st.CreateSession("operation-session", time.Now().Add(time.Hour), "user", ""); err != nil {
		t.Fatal(err)
	}
	const endpoint = "/api/files/upload-lease"
	const body = `{"dirId":"default","fileName":"uncertain.txt","fileSize":5,"operationId":"uncertain"}`
	var lease uploadLeaseResponse
	operationRequest(t, app, "POST", endpoint, "", body, 200, &lease)
	active, err := s.startUploadLease(security.HashToken(lease.Lease), "")
	if err != nil {
		t.Fatal(err)
	}
	if err := st.BeginUploadCommit(active.ID); err != nil {
		t.Fatal(err)
	}
	// Exercise the deferred finish used by uploadByLease when a failure
	// after the durable publication fence cannot establish non-delivery.
	s.finishUploadLease(active.ID, "")
	checkOperation(t, app, lease.OperationToken, "unknown", "", false)
	checkOperation(t, app, lease.OperationToken, "unknown", "", true)
	operationRequest(t, app, "POST", endpoint, "", body, 409, nil)
}
