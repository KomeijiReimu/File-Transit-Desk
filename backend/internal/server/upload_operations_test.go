package server

import (
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"filetrans-backend/internal/security"
	"filetrans-backend/internal/store"

	"github.com/gofiber/fiber/v2"
)

func operationRequest(t *testing.T, app *fiber.App, method, path, token, body string, status int, result any) {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if strings.HasSuffix(path, "/upload-lease") {
		req.Header.Set("Content-Type", "application/json")
		if strings.HasPrefix(path, "/api/") {
			req.AddCookie(&http.Cookie{Name: "sid", Value: "operation-session"})
		}
	}
	resp, err := app.Test(req, 5000)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != status {
		t.Fatalf("%s %s: status %d, want %d", method, path, resp.StatusCode, status)
	}
	if result != nil {
		decodeJSON(t, resp, result)
	}
}

func checkOperation(t *testing.T, app *fiber.App, token, wantState, wantName string, cancel bool) {
	t.Helper()
	method, path := "GET", "/t/upload-operation"
	if cancel {
		method, path = "POST", path+"/cancel"
	}
	var op store.UploadOperation
	operationRequest(t, app, method, path, token, "", 200, &op)
	if op.State != wantState || op.FileName != wantName {
		t.Fatalf("%s returned %+v; want state=%s name=%q", path, op, wantState, wantName)
	}
}

func TestUploadOperationRetryAndLostResponse(t *testing.T) {
	_, app, st, root, _ := newTransferGateTestServer(t)
	if err := st.CreateSession("operation-session", time.Now().Add(72*time.Hour), "user", ""); err != nil {
		t.Fatal(err)
	}
	const endpoint = "/api/files/upload-lease"
	const body = `{"dirId":"default","fileName":"same.txt","fileSize":0,"operationId":"stable-id"}`
	var first, second uploadLeaseResponse
	operationRequest(t, app, "POST", endpoint, "", body, 200, &first)
	if first.OperationID != "stable-id" || first.OperationToken == "" || first.OperationToken == first.Lease {
		t.Fatal("missing or non-independent operation credential")
	}
	operationRequest(t, app, "POST", endpoint, "", body, 409, nil)
	operationRequest(t, app, "GET", "/t/upload-operation", first.Lease, "", 401, nil)
	operationRequest(t, app, "POST", first.RawUploadURL, first.OperationToken, "", 401, nil)
	checkOperation(t, app, first.OperationToken, "ready", "", false)
	checkOperation(t, app, first.OperationToken, "cancelled", "", true)
	operationRequest(t, app, "POST", endpoint, "", strings.Replace(body, "same.txt", "other.txt", 1), 409, nil)
	operationRequest(t, app, "POST", endpoint, "", body, 200, &second)
	operationRequest(t, app, "POST", first.RawUploadURL, first.Lease, "", 401, nil)
	operationRequest(t, app, "POST", "/t/upload-operation/cancel", first.OperationToken, "", 401, nil)
	if err := os.WriteFile(filepath.Join(root, "same.txt"), []byte("old"), 0600); err != nil {
		t.Fatal(err)
	}
	var result uploadResponse
	operationRequest(t, app, "POST", second.RawUploadURL, second.Lease, "", 200, &result)
	if result.FileName != "same-1.txt" {
		t.Fatalf("raw response did not return final name: %+v", result)
	}
	if err := st.DeleteExpiredUploadLeases(time.Now()); err != nil {
		t.Fatal(err)
	}
	checkOperation(t, app, second.OperationToken, "completed", result.FileName, true)
	checkOperation(t, app, second.OperationToken, "completed", result.FileName, false)
	operationRequest(t, app, "POST", endpoint, "", body, 409, nil)
	if err := st.DeleteExpiredUploadLeases(time.Now().Add(25 * time.Hour)); err != nil {
		t.Fatal(err)
	}
	operationRequest(t, app, "GET", "/t/upload-operation", second.OperationToken, "", 401, nil)
	operationRequest(t, app, "POST", endpoint, "", body, 409, nil)
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 2 {
		t.Fatalf("unexpected files after replay: %v, %v", entries, err)
	}
}

func TestUploadOperationStartupPreservesReadyLegacyLease(t *testing.T) {
	root := t.TempDir()
	cfg := testConfig(root)
	st, err := store.Open(filepath.Join(t.TempDir(), "legacy.db"), 100)
	if err != nil {
		t.Fatal(err)
	}
	defer st.DB.Close()
	for _, key := range []string{"legacy-ready", "legacy-in-flight"} {
		lease := store.UploadLease{Hash: security.HashToken(key), Source: "session", SessionID: "deleted-session",
			DirID: "default", FileName: key + ".txt", FileSize: 5, ResourceFingerprint: testResourceFingerprint(t, cfg, "default"), ExpiresAt: time.Now().Add(time.Hour)}
		if err := st.CreateUploadLease(&lease); err != nil {
			t.Fatal(err)
		}
		if key == "legacy-in-flight" {
			if _, err := st.ReserveUploadLease(lease.Hash, time.Now()); err != nil {
				t.Fatal(err)
			}
		}
	}
	app := New(cfg, st)
	var failed int
	if err := st.DB.QueryRow(`SELECT count(*) FROM upload_operations WHERE state='failed'`).Scan(&failed); err != nil || failed != 1 {
		t.Fatalf("startup did not recover the interrupted lease: %d, %v", failed, err)
	}
	operationRequest(t, app, "POST", "/api/files/upload-raw-by-lease", "legacy-in-flight", "hello", 401, nil)
	var result uploadResponse
	operationRequest(t, app, "POST", "/api/files/upload-raw-by-lease", "legacy-ready", "hello", 200, &result)
	if result.FileName != "legacy-ready.txt" {
		t.Fatalf("legacy lease misplaced upload: %+v", result)
	}
}

func TestUploadOperationPublicCommitBoundary(t *testing.T) {
	for _, action := range []string{"cancel-before-register", "cancel", "admin", "revoke", "delete", "expire"} {
		t.Run(action, func(t *testing.T) {
			s, app, st, root, _ := newTransferGateTestServer(t)
			token := &store.Token{Hash: security.HashToken("operation-share"), Type: "upload", DirID: "default", ResourceFingerprint: testResourceFingerprint(t, s.cfg(), "default"), MaxUses: 1, ExpiresAt: sqlNullTime(time.Now().Add(time.Hour))}
			if err := st.CreateToken(token); err != nil {
				t.Fatal(err)
			}
			var lease uploadLeaseResponse
			operationRequest(t, app, "POST", "/t/operation-share/upload-lease", "", `{"fileName":"file.txt","fileSize":5}`, 200, &lease)
			arrived, resume := make(chan struct{}), make(chan struct{})
			pause := func() { close(arrived); <-resume }
			if action == "cancel-before-register" {
				s.beforeUploadTransferRegister = pause
			} else {
				s.beforeUploadFinalCommit = pause
			}
			done := make(chan int, 1)
			go func() {
				req := httptest.NewRequest("POST", lease.RawUploadURL, strings.NewReader("hello"))
				req.Header.Set("Authorization", "Bearer "+lease.Lease)
				resp, _ := app.Test(req, 5000)
				if resp == nil {
					done <- 0 // cancellation may close the transport
					return
				}
				resp.Body.Close()
				done <- resp.StatusCode
			}()
			defer func() {
				if resume != nil {
					close(resume)
				}
			}()
			select {
			case <-arrived:
			case status := <-done:
				t.Fatalf("request finished before gate: %d", status)
			case <-time.After(3 * time.Second):
				t.Fatal("request did not reach gate")
			}
			checkOperation(t, app, lease.OperationToken, "uploading", "", false)
			id := strconv.FormatInt(token.ID, 10)
			wantState, wantName := "failed", ""
			switch action {
			case "cancel-before-register", "cancel":
				wantState = "cancelled"
				checkOperation(t, app, lease.OperationToken, wantState, "", true)
			case "admin":
				wantState = "cancelled"
				if err := st.CreateSession("admin-op", time.Now().Add(time.Hour), "admin", "admin"); err != nil {
					t.Fatal(err)
				}
				rec := waitForRegisteredUpload(t, s, "file.txt")
				req := httptest.NewRequest("POST", fmt.Sprintf("/api/transfers/%s/cancel", rec.ID), nil)
				req.AddCookie(&http.Cookie{Name: "sid", Value: "admin-op"})
				resp, err := app.Test(req, 3000)
				if err != nil || resp.StatusCode != 200 {
					t.Fatalf("admin cancellation failed: %v, %v", resp, err)
				}
				resp.Body.Close()
			case "revoke":
				if err := st.RevokeTokenAndLeases(id); err != nil {
					t.Fatal(err)
				}
			case "delete":
				if err := st.DeleteTokenAndLeases(id); err != nil {
					t.Fatal(err)
				}
			case "expire":
				wantState, wantName = "completed", "file.txt"
				if _, err := st.DB.Exec(`UPDATE tokens SET expires_at=? WHERE id=?`, time.Now().Add(-time.Hour), token.ID); err != nil {
					t.Fatal(err)
				}
				if err := st.DeleteExpiredTokens(time.Now()); err != nil {
					t.Fatal(err)
				}
				if err := st.DeleteExpiredUploadLeases(time.Now().Add(48 * time.Hour)); err != nil {
					t.Fatal(err)
				}
			}
			close(resume)
			status := <-done
			resume = nil
			if (status == 200) != (action == "expire") {
				t.Fatalf("unexpected raw response status %d", status)
			}
			checkOperation(t, app, lease.OperationToken, wantState, wantName, false)
			data, err := os.ReadFile(filepath.Join(root, "file.txt"))
			if action == "expire" {
				if err != nil || string(data) != "hello" {
					t.Fatalf("natural expiry interrupted admitted upload: %q, %v", data, err)
				}
				if err := st.DeleteExpiredTokens(time.Now()); err != nil {
					t.Fatal(err)
				}
			} else if !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("unexpected publication: %v", err)
			}
			current, err := st.TokenByID(token.ID)
			if action == "expire" || action == "delete" {
				if !errors.Is(err, sql.ErrNoRows) {
					t.Fatalf("token should be gone: %v", err)
				}
			} else if err != nil || current.Uses != 0 || current.UploadedBytes != 0 {
				t.Fatalf("reservation not released: %+v, %v", current, err)
			}
			assertNoUploadTempFiles(t, root)
		})
	}
}
