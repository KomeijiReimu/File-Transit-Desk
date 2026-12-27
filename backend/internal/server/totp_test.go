package server

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/store"
	"github.com/pquerna/otp/totp"
)

func TestTOTPPolicyRevokesOnlySharedAccess(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "download.txt"), []byte("data"), 0600); err != nil {
		t.Fatal(err)
	}
	cfg := testConfig(root)
	cfg.Accounts.RegistrationApprovalRequired = false
	path := filepath.Join(t.TempDir(), "config.yaml")
	db := filepath.Join(t.TempDir(), "server.db")
	if err := config.SaveHostConfig(path, cfg, true); err != nil {
		t.Fatal(err)
	}
	start := func() *Runtime {
		t.Helper()
		loaded, err := config.Load(path)
		if err != nil {
			t.Fatal(err)
		}
		st, err := store.Open(db, 100)
		if err != nil {
			t.Fatal(err)
		}
		rt, err := NewRuntimeWithOptions(loaded, st, path, Options{DevFrontendPort: 5173})
		if err != nil {
			st.DB.Close()
			t.Fatal(err)
		}
		t.Cleanup(func() { rt.Shutdown() })
		return rt
	}
	rt := start()
	login := func() *http.Cookie {
		t.Helper()
		code, err := totp.GenerateCode(cfg.Auth.TOTPSecret, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		resp, _ := visitorRequest(t, rt, "POST", "/api/auth/login", `{"code":"`+code+`"}`, nil, 200)
		return responseCookie(t, resp, "sid")
	}
	resp, _ := visitorRequest(t, rt, "POST", "/api/auth/admin-login", `{"username":"admin","password":"secret"}`, nil, 200)
	admin := responseCookie(t, resp, "sid")
	_, body := visitorRequest(t, rt, "GET", "/api/config", "", admin, 200)
	if strings.Contains(body, cfg.Auth.TOTPSecret) || strings.Contains(body, "totpSecret") {
		t.Fatal("web config disclosed TOTP key")
	}
	const credentials = `{"username":"alice","password":"personal-pass"}`
	visitorRequest(t, rt, "POST", "/api/auth/register", credentials, nil, 201)
	resp, _ = visitorRequest(t, rt, "POST", "/api/auth/account-login", credentials, nil, 200)
	account := responseCookie(t, resp, "sid")
	shared := login()
	issue := func(owner *http.Cookie) (downloadLeaseResponse, uploadLeaseResponse) {
		t.Helper()
		_, body := visitorRequest(t, rt, "POST", "/api/files/download-lease", `{"dirId":"default","path":"download.txt"}`, owner, 200)
		var download downloadLeaseResponse
		if err := json.Unmarshal([]byte(body), &download); err != nil {
			t.Fatal(err)
		}
		_, body = visitorRequest(t, rt, "POST", "/api/files/upload-lease", `{"dirId":"default","fileName":"up.txt","fileSize":1}`, owner, 200)
		var upload uploadLeaseResponse
		if err := json.Unmarshal([]byte(body), &upload); err != nil {
			t.Fatal(err)
		}
		return download, upload
	}
	down, up := issue(shared)
	personalDown, personalUp := issue(account)
	update := func(policy string) {
		t.Helper()
		visitorRequest(t, rt, "PUT", "/api/config/accounts", policy, admin, 200, func(r *http.Request) {
			r.Header.Set("Origin", "http://"+visitorTestAddress)
		})
	}
	update(`{"totpEnabled":false}`)
	visitorRequest(t, rt, "GET", "/api/auth/me", "", shared, 401)
	if rt.store.SessionValid(shared.Value) {
		t.Fatal("shared session survived web disable")
	}
	if err := rt.store.CreateSession(shared.Value, time.Now().Add(time.Hour), "user", ""); err != nil {
		t.Fatal(err)
	}
	visitorRequest(t, rt, "POST", "/api/auth/heartbeat", "", shared, 401)
	update(`{"totpEnabled":true}`)
	visitorRequest(t, rt, "GET", "/api/auth/me", "", shared, 401)
	visitorRequest(t, rt, "GET", "/api/auth/me", "", account, 200)
	bearer := func(token string) func(*http.Request) {
		return func(r *http.Request) { r.Header.Set("Authorization", "Bearer "+token) }
	}
	visitorRequest(t, rt, "GET", down.URL, "", nil, 401)
	visitorRequest(t, rt, "GET", "/t/upload-operation", "", nil, 401, bearer(up.OperationToken))
	visitorRequest(t, rt, "POST", up.RawUploadURL, "x", nil, 401, bearer(up.Lease))
	visitorRequest(t, rt, "GET", personalDown.URL, "", nil, 200)
	visitorRequest(t, rt, "GET", "/t/upload-operation", "", nil, 200, bearer(personalUp.OperationToken))
	visitorRequest(t, rt, "POST", personalUp.RawUploadURL, "x", nil, 200, bearer(personalUp.Lease))
	shared = login()
	if err := rt.Shutdown(); err != nil {
		t.Fatal(err)
	}
	loaded, err := config.Load(path)
	if err != nil {
		t.Fatal(err)
	}
	loaded.Auth.TOTPSecret = "MFRGGZDFMZTWQ2LK"
	if err := config.SaveHostConfig(path, loaded, false); err != nil {
		t.Fatal(err)
	}
	rt = start()
	visitorRequest(t, rt, "GET", "/api/auth/me", "", shared, 401)
	visitorRequest(t, rt, "GET", "/api/auth/me", "", account, 200)
}
