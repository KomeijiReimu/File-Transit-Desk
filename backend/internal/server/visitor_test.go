package server

import (
	"encoding/json"
	"io"
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/fsutil"
	"filetrans-backend/internal/security"
	"filetrans-backend/internal/store"

	"github.com/gofiber/fiber/v2"
	"github.com/valyala/fasthttp"
)

const visitorTestAddress = "127.0.0.1:17878"

func visitorRuntime(t *testing.T, cfg *config.Config, passwordHash string) *Runtime {
	t.Helper()
	return visitorRuntimeWithPolicy(t, cfg, VisitorPolicy{PasswordHash: passwordHash})
}

func visitorRuntimeWithPolicy(t *testing.T, cfg *config.Config, policy VisitorPolicy) *Runtime {
	t.Helper()
	st, err := store.Open(":memory:", 100)
	if err != nil {
		t.Fatal(err)
	}
	cfg.Server.Host = "127.0.0.1"
	cfg.Server.Port = 17878
	policy.Address = visitorTestAddress
	rt, err := NewRuntimeWithOptions(cfg, st, "", Options{DevFrontendPort: 5173, Visitor: &policy})
	if err != nil {
		st.DB.Close()
		t.Fatal(err)
	}
	t.Cleanup(func() { rt.Shutdown() })
	return rt
}

func visitorRequest(t *testing.T, rt *Runtime, method, path, body string, cookie *http.Cookie, status int, edit ...func(*http.Request)) (*http.Response, string) {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Host = visitorTestAddress
	if method == "POST" && !strings.HasPrefix(path, "/t/") {
		req.Header.Set("Origin", "http://"+visitorTestAddress)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	for _, fn := range edit {
		fn(req)
	}
	resp, err := rt.App.Test(req, 5000)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil || resp.StatusCode != status {
		t.Fatalf("%s %s: want %d, got %d: %s (%v)", method, path, status, resp.StatusCode, b, err)
	}
	return resp, string(b)
}

func visitTestSession(t *testing.T, rt *Runtime, password string) (*http.Cookie, string) {
	t.Helper()
	input, _ := json.Marshal(map[string]string{"password": password})
	resp, body := visitorRequest(t, rt, "POST", "/api/auth/visit", string(input), nil, 200)
	cookie := responseCookie(t, resp, "visitor_sid")
	if !cookie.HttpOnly || cookie.Value == "" || len(resp.Cookies()) != 1 {
		t.Fatal("expected only a nonempty HttpOnly visitor cookie")
	}
	sess, err := rt.store.Session(cookie.Value)
	if err != nil || sess.ID == cookie.Value || sess.UserID.Valid || sess.AuthMethod != "visitor" {
		t.Fatalf("invalid visitor session: %v", err)
	}
	_, me := visitorRequest(t, rt, "GET", "/api/auth/me", "", cookie, 200)
	access := "open"
	if password != "" {
		access = "password"
	}
	binding := sessionBindingForID(sess.ID)
	for _, result := range []string{body, me} {
		var got map[string]any
		if json.Unmarshal([]byte(result), &got) != nil || got["authenticated"] != true || got["access"] != access || got["role"] != "user" ||
			got["authMethod"] != "visitor" || got["name"] != "访客" || got["visitorChat"] != rt.server.visitor.chat || got["sessionBinding"] != binding || got["idleExpiresAt"] == nil || got["expiresAt"] == nil ||
			strings.Contains(result, "userId") || strings.Contains(result, cookie.Value) || strings.Contains(result, sess.ID) {
			t.Fatalf("unexpected visitor identity: %s", result)
		}
	}
	return cookie, binding
}

func TestVisitorSessionsIndependentAndRoutesIsolated(t *testing.T) {
	cfg := testConfig(t.TempDir())
	cfg.Accounts.RegistrationEnabled = true
	rt := visitorRuntime(t, cfg, "")
	_, options := visitorRequest(t, rt, "GET", "/api/auth/options", "", nil, 200)
	if !strings.Contains(options, `"access":"open"`) || strings.Contains(options, ":true") {
		t.Fatal(options)
	}
	visitorRequest(t, rt, "GET", "/api/health/live", "", nil, 200)
	visitorRequest(t, rt, "GET", "/api/dirs", "", nil, 401)
	a, first := visitTestSession(t, rt, "")
	b, second := visitTestSession(t, rt, "")
	if a.Value == b.Value || first == second {
		t.Fatal("two visits from one IP shared a session")
	}
	visitorRequest(t, rt, "GET", "/api/dirs", "", b, 409, func(r *http.Request) { r.Header.Set(sessionBindingHeader, first) })
	visitorRequest(t, rt, "POST", "/api/auth/heartbeat", "", a, 200)
	visitorRequest(t, rt, "POST", "/api/auth/logout", "", a, 200)
	visitorRequest(t, rt, "GET", "/api/auth/me", "", a, 401)
	visitorRequest(t, rt, "GET", "/api/dirs", "", b, 200)
	visitorRequest(t, rt, "GET", "/api/upload-policy", "", b, 200)
	visitorRequest(t, rt, "GET", "/api/auth/me", "", &http.Cookie{Name: "sid", Value: b.Value}, 401)
	if err := rt.store.CreateSession("admin", time.Now().Add(time.Hour), "admin", "admin"); err != nil {
		t.Fatal(err)
	}
	visitorRequest(t, rt, "GET", "/api/auth/me", "", &http.Cookie{Name: "visitor_sid", Value: "admin"}, 401)
	for _, path := range []string{"/api/admin/users", "/API/CONFIG/", "/api/chat/messages", "/api/chat/capabilities", "/api/tokens", "/api/transfers/active", "/api/audit/logs"} {
		visitorRequest(t, rt, "GET", path, "", b, 404)
	}
	for _, path := range []string{"/api/auth/register", "/api/auth/login", "/api/auth/admin-login", "/api/auth/account-login", "/api/auth/change-password", "/api/files/upload"} {
		visitorRequest(t, rt, "POST", path, "{}", b, 404)
	}
}

func TestVisitorOriginAndPasswordAdmission(t *testing.T) {
	cfg := testConfig(t.TempDir())
	cfg.Abuse.Login.IPMaxFailures = 1
	cfg.CORS.AllowOrigins = []string{"http://foreign.example"}
	rt := visitorRuntime(t, cfg, cfg.Auth.Admin.PasswordHash)
	_, options := visitorRequest(t, rt, "GET", "/api/auth/options", "", nil, 200)
	if !strings.Contains(options, `"access":"password"`) || strings.Contains(options, cfg.Auth.Admin.PasswordHash) {
		t.Fatal(options)
	}
	for _, change := range []func(*http.Request){
		func(r *http.Request) { r.Header.Del("Origin") },
		func(r *http.Request) { r.Header.Set("Origin", "http://foreign.example") },
		func(r *http.Request) { r.Header.Set("Origin", "null") },
		func(r *http.Request) { r.Header.Add("Origin", "http://foreign.example") },
		func(r *http.Request) { r.Host = "foreign.example"; r.Header.Set("Origin", "http://foreign.example") },
		func(r *http.Request) { r.Host = "127.0.0.1:18080" },
	} {
		visitorRequest(t, rt, "POST", "/API/AUTH/VISIT/", "{}", nil, 403, change)
	}
	visitorRequest(t, rt, "POST", "/api/auth/visit", strings.Repeat("x", maxAdminLoginBodyBytes+1), nil, 413)
	cookie, _ := visitTestSession(t, rt, "secret")
	visitorRequest(t, rt, "GET", "/api/dirs", "", cookie, 403, func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") })
	visitorRequest(t, rt, "POST", "/api/auth/logout", "", cookie, 403, func(r *http.Request) { r.Header.Del("Origin") })
	visitorRequest(t, rt, "GET", "/api/auth/me", "", cookie, 200)
	visitorRequest(t, rt, "POST", "/api/auth/visit", `{"password":"wrong"}`, nil, 401)
	resp, _ := visitorRequest(t, rt, "POST", "/api/auth/visit", `{"password":"secret"}`, nil, 429)
	if resp.Header.Get("Retry-After") == "" || len(resp.Cookies()) != 0 {
		t.Fatal("expected rate limit without issuing a cookie")
	}
}

type visitorTestConn struct{ net.Conn }

func (visitorTestConn) LocalAddr() net.Addr {
	return &net.TCPAddr{IP: net.IPv4(192, 168, 1, 7), Port: 17878}
}

func TestVisitorWildcardPinsDestination(t *testing.T) {
	policy := VisitorPolicy{Address: "0.0.0.0:17878"}
	access, err := newVisitorAccess(&policy)
	if err != nil {
		t.Fatal(err)
	}
	app := fiber.New()
	app.Use(access.guard)
	app.Post("/api/auth/visit", func(c *fiber.Ctx) error { return c.SendStatus(200) })
	for host, want := range map[string]int{"192.168.1.7:17878": 200, "192.168.1.7:17879": 403, "0.0.0.0:17878": 403, "192.168.1.8:17878": 403, "foreign.example:17878": 403} {
		var ctx fasthttp.RequestCtx
		ctx.Init2(visitorTestConn{}, nil, false)
		ctx.Request.Header.SetMethod("POST")
		ctx.Request.SetRequestURI("/api/auth/visit")
		ctx.Request.Header.SetHost(host)
		ctx.Request.Header.Set("Origin", "http://"+host)
		ctx.Request.Header.Set("X-Forwarded-Host", host)
		app.Handler()(&ctx)
		if got := ctx.Response.StatusCode(); got != want {
			t.Errorf("host %s: got %d, want %d", host, got, want)
		}
	}
	policy.PasswordHash = "invalid"
	if _, err := newVisitorAccess(&policy); err == nil {
		t.Fatal("invalid password configuration must not enable open access")
	}
}

func TestVisitorDropBoxIsWriteOnly(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "hidden.txt"), []byte("private"), 0600); err != nil {
		t.Fatal(err)
	}
	cfg := testConfig(root)
	cfg.Storage.Dirs[0].AllowDownload = false
	rt := visitorRuntime(t, cfg, "")
	rt.server.openDirectory = func(string) (fsutil.DirectoryReader, error) {
		t.Error("drop box listing opened the directory")
		return nil, os.ErrPermission
	}
	cookie, _ := visitTestSession(t, rt, "")
	_, body := visitorRequest(t, rt, "GET", "/api/files/list?dirId=default", "", cookie, 200)
	var listing fileListResponse
	if json.Unmarshal([]byte(body), &listing) != nil || listing.Entries == nil || len(listing.Entries) != 0 || listing.CanDownload || !listing.CanUpload || listing.ScannedEntries != 0 || strings.Contains(body, "hidden") {
		t.Fatal(body)
	}
	visitorRequest(t, rt, "GET", "/api/files/list?dirId=default&path=sub", "", cookie, 403)
	visitorRequest(t, rt, "GET", "/api/files/download?dirId=default&path=hidden.txt", "", cookie, 403)
	visitorRequest(t, rt, "POST", "/api/files/download-lease", `{"dirId":"default","path":"hidden.txt"}`, cookie, 403)
	visitorRequest(t, rt, "POST", "/api/files/upload-lease", `{"dirId":"default","path":"sub","fileName":"x.txt","fileSize":1}`, cookie, 403)
	_, body = visitorRequest(t, rt, "POST", "/api/files/upload-lease", `{"dirId":"default","fileName":"x.txt","fileSize":1}`, cookie, 200)
	var lease uploadLeaseResponse
	if err := json.Unmarshal([]byte(body), &lease); err != nil {
		t.Fatal(err)
	}
	bearer := func(r *http.Request) { r.Header.Set("Authorization", "Bearer "+lease.Lease) }
	visitorRequest(t, rt, "POST", lease.RawUploadURL, "x", nil, 200, bearer)
	if data, err := os.ReadFile(filepath.Join(root, "x.txt")); err != nil || string(data) != "x" {
		t.Fatalf("upload: %s %v", data, err)
	}
	// A stale or externally inserted ticket must not bypass the issue-time restriction.
	stale := store.UploadLease{Hash: security.HashToken("stale"), Source: "session", DirID: "default", Path: "sub", FileName: "x.txt", FileSize: 1,
		ResourceFingerprint: testResourceFingerprint(t, cfg, "default"), ExpiresAt: time.Now().Add(time.Minute)}
	if err := rt.store.CreateUploadLease(&stale); err != nil {
		t.Fatal(err)
	}
	lease.Lease = "stale"
	visitorRequest(t, rt, "POST", lease.RawUploadURL, "x", nil, 403, bearer)
	visitorRequest(t, rt, "POST", lease.UploadURL, "x", nil, 403, bearer)
}

func TestVisitorSelectivePublicLinkAndLimits(t *testing.T) {
	root := t.TempDir()
	selected := config.Dir{ID: "one", Type: config.ResourceFile, Name: "Selected", Path: filepath.Join(root, "one.txt"), AllowDownload: true}
	if err := os.WriteFile(selected.Path, []byte("selected contents"), 0600); err != nil {
		t.Fatal(err)
	}
	cfg := testConfig(root)
	cfg.SetResources([]config.Dir{selected})
	rt := visitorRuntime(t, cfg, cfg.Auth.Admin.PasswordHash)
	if total, file := rt.HostUploadLimits(); total != cfg.Storage.UploadMaxMB || file != cfg.Storage.UploadMaxFileMB {
		t.Fatalf("unexpected limits: %d, %d", total, file)
	}
	for _, limits := range [][2]int{{-1, 1}, {1, -1}, {math.MaxInt, 1}, {int(cfg.Tokens.MaxTTLSeconds/60) + 1, 1}} {
		if _, err := rt.HostLinkWithLimits(selected, "download", limits[0], limits[1]); err == nil {
			t.Fatalf("invalid limits allowed: %v", limits)
		}
	}
	if int64(math.MaxInt) > 1<<53-1 {
		if _, err := rt.HostLinkWithLimits(selected, "download", 1, math.MaxInt); err == nil {
			t.Fatal("accepted imprecise use limit")
		}
	}
	if _, err := rt.HostLink(selected, "upload"); err == nil {
		t.Fatal("created an upload link for a download-only file")
	}
	stale := selected
	stale.Path = filepath.Join(root, "other.txt")
	if _, err := rt.HostLink(stale, "download"); err == nil {
		t.Fatal("accepted a different file with the same ID")
	}
	for _, minutes := range []int{0, 2} {
		start := time.Now()
		var path string
		var err error
		if minutes == 0 {
			path, err = rt.HostLink(selected, "download")
		} else {
			path, err = rt.HostLinkWithLimits(selected, "download", minutes, 1)
		}
		if err != nil {
			t.Fatal(err)
		}
		public := "/t/" + strings.TrimPrefix(path, "/share/")
		_, body := visitorRequest(t, rt, "GET", public+"/info", "", nil, 200)
		var info struct {
			Valid     bool
			Path      string
			MaxUses   int
			ExpiresAt time.Time
		}
		if json.Unmarshal([]byte(body), &info) != nil || !info.Valid || info.Path != "one.txt" || strings.Contains(body, root) {
			t.Fatalf("invalid public preview: %s", body)
		}
		ttl, uses := time.Duration(minutes)*time.Minute, 1
		if minutes == 0 {
			ttl, uses = time.Duration(cfg.Tokens.DefaultTTLSeconds)*time.Second, 0
		}
		if info.MaxUses != uses || info.ExpiresAt.Before(start.Add(ttl)) || info.ExpiresAt.After(time.Now().Add(ttl)) {
			t.Fatalf("incorrect link limits: %s", body)
		}
		visitorRequest(t, rt, "GET", "/api/dirs", "", nil, 401)
		visitorRequest(t, rt, "POST", public+"/download-lease", "", nil, 403, func(r *http.Request) { r.Header.Set("Origin", "http://other.example") })
		_, body = visitorRequest(t, rt, "POST", public+"/download-lease", "", nil, 200)
		var lease downloadLeaseResponse
		if json.Unmarshal([]byte(body), &lease) != nil || !strings.HasPrefix(lease.URL, "/t/") {
			t.Fatalf("missing public lease: %s", body)
		}
		_, content := visitorRequest(t, rt, "GET", lease.URL, "", nil, 200)
		if content != "selected contents" {
			t.Fatalf("wrong public download: %s", content)
		}
		if uses == 1 {
			_, body = visitorRequest(t, rt, "GET", public+"/info", "", nil, 200)
			if !strings.Contains(body, `"valid":false`) {
				t.Fatalf("one-use link still active: %s", body)
			}
			links, err := rt.DeskLinks()
			if err != nil || len(links) != 2 || links[0].Valid || links[0].Revoked || links[0].Reason != "exhausted" {
				t.Fatalf("exhausted link must remain revocable: %+v, %v", links, err)
			}
			visitorRequest(t, rt, "GET", lease.URL, "", nil, http.StatusOK)
			if err := rt.DeskRevoke(links[0].ID); err != nil {
				t.Fatal(err)
			}
			visitorRequest(t, rt, "GET", lease.URL, "", nil, http.StatusUnauthorized)
			links, err = rt.DeskLinks()
			if err != nil || len(links) != 2 || links[0].Valid || !links[0].Revoked || links[0].Reason != "revoked" || !links[1].Valid {
				t.Fatalf("expected only the selected link to be revoked: %+v, %v", links, err)
			}
		}
	}
	cookie, _ := visitTestSession(t, rt, "secret")
	_, body := visitorRequest(t, rt, "GET", "/api/files/list?dirId=one", "", cookie, 200)
	if !strings.Contains(body, `"name":"one.txt"`) {
		t.Fatal(body)
	}
	visitorRequest(t, rt, "GET", "/api/files/list?dirId=default", "", cookie, 404)
	visitorRequest(t, rt, "POST", "/api/files/download-lease", `{"dirId":"one","path":"one.txt"}`, cookie, 200)
}

func TestVisitorSessionLimit(t *testing.T) {
	rt := visitorRuntime(t, testConfig(t.TempDir()), "")
	cookie, _ := visitTestSession(t, rt, "")
	if _, err := rt.store.DB.Exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x < ?)
		INSERT INTO sessions(id,expires_at,idle_expires_at,last_seen_at,created_at,role,name,auth_method)
		SELECT x,expires_at,idle_expires_at,last_seen_at,created_at,role,name,auth_method FROM n, sessions`, maxVisitorSessions-1); err != nil {
		t.Fatal(err)
	}
	resp, _ := visitorRequest(t, rt, "POST", "/api/auth/visit", "{}", nil, 429)
	if len(resp.Cookies()) != 0 {
		t.Fatal("issued session beyond limit")
	}
	visitorRequest(t, rt, "POST", "/api/auth/logout", "", cookie, 200)
	visitTestSession(t, rt, "")
}

func TestAccountPasswordByteBoundary(t *testing.T) {
	for _, password := range []string{"x", " ", "密", strings.Repeat("x", 1024)} {
		if _, err := normalizeAccountCreate(accountCreateRequest{Username: "Alice", Password: password}); err != nil {
			t.Errorf("rejected %d-byte password: %v", len(password), err)
		}
	}
	for _, password := range []string{"", strings.Repeat("x", 1025), strings.Repeat("密", 342)} {
		if err := validateAccountPassword(password); err == nil {
			t.Errorf("accepted %d-byte password", len(password))
		}
	}
}
