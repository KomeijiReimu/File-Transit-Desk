package server

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"filetrans-backend/internal/store"
)

func TestDisableRemoteAdminRevokesWebAccessOnly(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "download.txt"), []byte("data"), 0600); err != nil {
		t.Fatal(err)
	}
	cfg := testConfig(root)
	path := filepath.Join(t.TempDir(), "service.db")
	start := func(disabled bool) *Runtime {
		t.Helper()
		st, err := store.Open(path, 100)
		if err != nil {
			t.Fatal(err)
		}
		rt, err := NewRuntimeWithOptions(cfg, st, "", Options{DevFrontendPort: 5173, DisableRemoteAdmin: disabled})
		if err != nil {
			st.DB.Close()
			t.Fatal(err)
		}
		t.Cleanup(func() { rt.Shutdown() })
		return rt
	}
	rt := start(false)
	const credentials = `{"username":"admin","password":"secret"}`
	resp, _ := visitorRequest(t, rt, "POST", "/api/auth/admin-login", credentials, nil, 200)
	admin := responseCookie(t, resp, "sid")
	user := &http.Cookie{Name: "sid", Value: "totp-session"}
	if err := rt.store.CreateSession(user.Value, time.Now().Add(time.Hour), "user", ""); err != nil {
		t.Fatal(err)
	}
	issue := func(cookie *http.Cookie) (downloadLeaseResponse, uploadLeaseResponse) {
		t.Helper()
		_, body := visitorRequest(t, rt, "POST", "/api/files/download-lease", `{"dirId":"default","path":"download.txt"}`, cookie, 200)
		var download downloadLeaseResponse
		if err := json.Unmarshal([]byte(body), &download); err != nil {
			t.Fatal(err)
		}
		_, body = visitorRequest(t, rt, "POST", "/api/files/upload-lease", `{"dirId":"default","fileName":"up.txt","fileSize":1}`, cookie, 200)
		var upload uploadLeaseResponse
		if err := json.Unmarshal([]byte(body), &upload); err != nil {
			t.Fatal(err)
		}
		return download, upload
	}
	adminDownload, adminUpload := issue(admin)
	userDownload, userUpload := issue(user)
	link, err := rt.HostLink(rt.HostResources()[0], "upload")
	if err != nil {
		t.Fatal(err)
	}
	if err := rt.Shutdown(); err != nil {
		t.Fatal(err)
	}

	rt = start(true)
	_, options := visitorRequest(t, rt, "GET", "/api/auth/options", "", nil, 200)
	if !strings.Contains(options, `"adminLoginEnabled":false`) || !strings.Contains(options, `"accountLoginEnabled":true`) {
		t.Fatal(options)
	}
	visitorRequest(t, rt, "POST", "/api/auth/admin-login", credentials, nil, 403)
	if rt.store.SessionValid(admin.Value) {
		t.Fatal("admin session survived restart")
	}
	bearer := func(token string) func(*http.Request) {
		return func(r *http.Request) { r.Header.Set("Authorization", "Bearer "+token) }
	}
	visitorRequest(t, rt, "GET", adminDownload.URL, "", nil, 401)
	visitorRequest(t, rt, "POST", adminUpload.RawUploadURL, "x", nil, 401, bearer(adminUpload.Lease))
	visitorRequest(t, rt, "GET", "/t/upload-operation", "", nil, 401, bearer(adminUpload.OperationToken))
	// A session inserted after startup must not bypass the runtime check,
	// even on handlers that don't require adminOnly.
	if err := rt.store.CreateSession(admin.Value, time.Now().Add(time.Hour), "admin", "admin"); err != nil {
		t.Fatal(err)
	}
	for _, endpoint := range []string{"/api/auth/me", "/api/config", "/api/dirs", "/api/files/list?dirId=default"} {
		visitorRequest(t, rt, "GET", endpoint, "", admin, 401)
	}
	visitorRequest(t, rt, "POST", "/api/auth/heartbeat", "", admin, 401)
	visitorRequest(t, rt, "GET", "/api/auth/me", "", user, 200)
	visitorRequest(t, rt, "GET", userDownload.URL, "", nil, 200)
	visitorRequest(t, rt, "GET", "/t/upload-operation", "", nil, 200, bearer(userUpload.OperationToken))
	visitorRequest(t, rt, "POST", userUpload.RawUploadURL, "x", nil, 200, bearer(userUpload.Lease))
	_, info := visitorRequest(t, rt, "GET", "/t/"+strings.TrimPrefix(link, "/share/")+"/info", "", nil, 200)
	if !strings.Contains(info, `"valid":true`) {
		t.Fatalf("public token revoked: %s", info)
	}
	if _, err := rt.HostLink(rt.HostResources()[0], "upload"); err != nil {
		t.Fatalf("local link creation: %v", err)
	}
}
