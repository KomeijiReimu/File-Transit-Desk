package host

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/security"
)

func testDesk(t *testing.T, root string) *Controller {
	t.Helper()
	c, err := NewDesk(root)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := c.Close(); err != nil {
			t.Error(err)
		}
	})
	return c
}

func localDeskSettings(t *testing.T, c *Controller) Settings {
	t.Helper()
	in := c.State().Settings
	port, l := localPort(t)
	_ = l.Close()
	in.AutoHost, in.Host, in.Port = false, "127.0.0.1", port
	return in
}

func TestDeskLAN(t *testing.T) {
	ip := netip.MustParseAddr
	unusable := []lanIP{{"eth0", ip("198.51.100.9")}, {"wlan0", ip("0.0.0.0")}, {"utun0", ip("10.2.1.3")}, {"docker0", ip("172.17.0.1")}, {"vEthernet (WSL)", ip("172.22.44.1")}}
	routes := map[netip.Addr]int{ip("10.2.1.3"): 3, ip("192.168.7.6"): 1}
	if got := chooseLAN(unusable, routes); got != "127.0.0.1" {
		t.Fatalf("unsafe fallback: %s", got)
	}
	usable := append(unusable, lanIP{"en0", ip("10.0.0.2")}, lanIP{"wlan0", ip("192.168.7.6")})
	if got := chooseLAN(usable, routes); got != "192.168.7.6" {
		t.Fatalf("ignored private route: %s", got)
	}
	c := testDesk(t, t.TempDir())
	s := c.State()
	if !s.Settings.AutoHost || s.Settings.Host != lanHost() || s.Settings.Access != "open" || s.Running || s.Error != "" {
		t.Fatalf("fresh desk: %+v", s)
	}
	// A persisted automatic address is only a hint, never a binding decision.
	in := s.Settings
	in.Host = "0.0.0.0"
	if err := c.Save(in); err != nil || c.State().Settings.Host != lanHost() {
		t.Fatalf("auto host not refreshed on save: %v", err)
	}
	c.profiles[quick].Server.Host = "203.0.113.9"
	c.profiles[quick].Server.Port = 0 // fail validation before any external bind
	if err := c.Start(); err == nil || c.State().Settings.Host != lanHost() {
		t.Fatal("automatic host not refreshed on start")
	}
}

func TestDeskLegacyIsolation(t *testing.T) {
	root := t.TempDir()
	legacy := newHost(t, root)
	old := legacy.State().Settings
	old.Resources[0].AllowDownload = true
	if err := legacy.Save(old); err != nil {
		t.Fatal(err)
	}
	_ = legacy.Close()
	c := testDesk(t, root)
	s := c.State()
	if s.Error != "" || s.Settings.Access != "open" || len(s.Settings.Resources) != 1 || s.Inbox != filepath.Join(root, "desk-inbox") || s.Settings.Resources[0].Path != s.Inbox || !s.Settings.Resources[0].AllowUpload || s.Settings.Resources[0].AllowDownload {
		t.Fatalf("inherited token-only grants: %+v", s)
	}
	in := localDeskSettings(t, c)
	in.Access, in.AccessPassword = "password", "1234"
	in.UploadMaxMB, in.UploadMaxFileMB = 16, 8
	if err := c.Save(in); err != nil {
		t.Fatal(err)
	}
	_ = c.Close()
	cli := newHost(t, root)
	if got := cli.State().Settings; !config.SameDir(got.Resources[0], old.Resources[0]) || got.Access != "" {
		t.Fatal("visitor save modified token-only profile")
	}
	accounts, err := cli.Profile(service)
	if err != nil {
		t.Fatal(err)
	}
	accounts.Password, accounts.GuestPassword, accounts.Port = "1234", "1234", in.Port
	if err := cli.Save(accounts); err != nil {
		t.Fatal(err)
	}
	if err := cli.StartService(); err != nil {
		t.Fatal(err)
	}
	stop(t, cli)
	tokenOnly, err := cli.Profile(quick)
	if err != nil {
		t.Fatal(err)
	}
	if err := cli.Save(tokenOnly); err != nil {
		t.Fatal(err)
	}
	_ = cli.Close()
	c = testDesk(t, root)
	if got := c.State(); got.Settings.Access != "accounts" || !got.AdminConfigured || !got.GuestEnabled {
		t.Fatalf("account downgrade: %+v", got)
	}
	q, err := c.Profile(quick)
	if err != nil || q.Access != "password" || q.UploadMaxMB != 16 || q.UploadMaxFileMB != 8 || !config.SameDir(q.Resources[0], in.Resources[0]) {
		t.Fatalf("visitor settings lost: %+v %v", q, err)
	}
	if err := c.Save(q); err != nil {
		t.Fatal(err)
	}
	_ = c.Close()
	c = testDesk(t, root)
	if got := c.State(); got.Settings.Access != "password" || !got.AdminConfigured || got.Settings.AutoHost || got.Settings.Port != in.Port {
		t.Fatalf("visitor reactivation: %+v", got)
	}
	v := c.disk.Visitor
	if ok, err := security.Verify(v.PasswordHash, []byte("1234")); err != nil || !ok {
		t.Fatal("visitor password not preserved across account saves")
	}
	data, err := json.Marshal(c.State())
	if err != nil || strings.Contains(string(data), "argon2") || strings.Contains(string(data), "accessPassword") {
		t.Fatal("state exposed visitor credentials")
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(request(t, c, "GET", "/api/auth/options", "", 200), `"access":"password"`) {
		t.Fatal("incorrect visitor access policy")
	}
}

func TestDeskRejectDamagedProfiles(t *testing.T) {
	const legacy = "mode: quick\nhost: 127.0.0.1\nport: 17878\nresources: []\n"
	const visitor = legacy + "visitor:\n  version: 1\n  host: 127.0.0.1\n  port: 17878\n  upload_max_mb: 10\n  upload_max_file_mb: 5\n  resources: []\n"
	for name, data := range map[string]string{
		"invalid-resource": strings.Replace(legacy, "[]", "[{}]", 1),
		"syntax":           "mode: [", "null": legacy + "visitor: null\n", "missing-hash": visitor + "  access: password\n",
		"corrupt-hash": visitor + "  access: password\n  password_hash: broken\n", "unknown": visitor + "  access: invalid\n",
		"downgrade": visitor + "  access: open\n  password_hash: broken\n", "version": strings.Replace(visitor, "version: 1", "version: 2", 1) + "  access: open\n",
		"server.db": "broken", ".host-pending.json": "{}", "settings.yaml": "bad",
	} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			private := filepath.Join(root, "private")
			if err := os.Mkdir(private, 0700); err != nil {
				t.Fatal(err)
			}
			file := "host.yaml"
			if strings.Contains(name, ".") {
				file = name
			}
			if err := os.WriteFile(filepath.Join(private, file), []byte(data), 0600); err != nil {
				t.Fatal(err)
			}
			c := testDesk(t, root)
			if c.State().Error == "" || c.Start() == nil || c.State().Running || c.Apply(localDeskSettings(t, c)) == nil {
				t.Fatal("damaged settings allowed a new authority")
			}
		})
	}
}

func TestDeskLegacyAccounts(t *testing.T) {
	root := t.TempDir()
	c := newHost(t, root)
	account, err := c.Profile(service)
	if err != nil {
		t.Fatal(err)
	}
	account.Password = "1234"
	if err := c.Save(account); err != nil {
		t.Fatal(err)
	}
	_ = c.Close()
	// Some old installations have only the layered account files and DB.
	if err := os.Remove(c.profilePath()); err != nil {
		t.Fatal(err)
	}
	desk := testDesk(t, root)
	if s := desk.State(); s.Error != "" || !s.AdminConfigured || s.Settings.Mode != service || s.Settings.Access != "accounts" || s.Settings.AutoHost || !s.Settings.RemoteAdmin {
		t.Fatalf("legacy account settings were downgraded: %+v", s)
	}
	_ = desk.Close()
	if err := os.Remove(c.profiles[service].Database.Path); err != nil {
		t.Fatal(err)
	}
	desk = testDesk(t, root)
	if desk.State().Error == "" || desk.Start() == nil {
		t.Fatal("account database silently recreated")
	}
}

func deskRequests(t *testing.T, c *Controller) func(string, string, int) string {
	t.Helper()
	do := deskHTTP(t, c)
	return func(path, body string, status int) string {
		t.Helper()
		method := "GET"
		if body != "" {
			method = "POST"
		}
		return do(method, path, body, status)
	}
}

func deskHTTP(t *testing.T, c *Controller) func(string, string, string, int) string {
	t.Helper()
	jar, _ := cookiejar.New(nil)
	client := http.Client{Timeout: 4 * time.Second, Jar: jar}
	origin := c.State().Addresses[0]
	return func(method, path, body string, status int) string {
		t.Helper()
		req, err := http.NewRequest(method, origin+path, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Origin", origin)
		req.Close = true
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		b, _ := io.ReadAll(res.Body)
		if res.StatusCode != status {
			t.Fatalf("%s: expected %d, got %d: %s", path, status, res.StatusCode, b)
		}
		return string(b)
	}
}

func TestDeskApplyRotatesVisitor(t *testing.T) {
	c := testDesk(t, t.TempDir())
	in := localDeskSettings(t, c)
	if err := c.Apply(in); err != nil || c.State().Running {
		t.Fatalf("apply when stopped: %v", err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	check := deskRequests(t, c)
	check("/api/auth/visit", "{}", 200)
	check("/api/dirs", "", 200)
	s := c.State()
	resource := s.Settings.Resources[0]
	link, err := c.LinkSelectedWithLimits(resource, "upload", 10, 2, s.ManagementID)
	if err != nil {
		t.Fatal(err)
	}
	info := "/t/" + strings.TrimPrefix(link, "/share/") + "/info"
	if !strings.Contains(request(t, c, "GET", info, "", 200), `"maxUses":2`) {
		t.Fatal("missing use limit")
	}
	in = s.Settings
	in.Access = "password"
	if c.Apply(in) == nil || c.State().ManagementID != s.ManagementID {
		t.Fatal("invalid password change restarted service")
	}
	in.AccessPassword = "1234"
	if err := c.Apply(in); err != nil {
		t.Fatal(err)
	}
	check("/api/dirs", "", 401)
	check("/api/auth/visit", "{}", 401)
	check("/api/auth/visit", `{"password":"1234"}`, 200)
	if !strings.Contains(request(t, c, "GET", info, "", 200), `"valid":false`) {
		t.Fatal("old link survived password change")
	}
	for _, stale := range []string{"", s.ManagementID} {
		if _, err := c.LinkSelectedWithLimits(resource, "upload", 0, 0, stale); err == nil {
			t.Fatal("stale management view issued a link")
		}
	}
	in = c.State().Settings
	in.Resources = []config.Dir{}
	if err := c.Apply(in); err != nil {
		t.Fatal(err)
	}
	check("/api/dirs", "", 401)
	if _, err := c.LinkSelected(resource, "upload"); err == nil {
		t.Fatal("revoked resource issued a link")
	}
	accounts, err := c.Profile(service)
	if err != nil {
		t.Fatal(err)
	}
	accounts.Password, accounts.Host, accounts.AutoHost, accounts.Port = "1234", in.Host, false, in.Port
	if err := c.Apply(accounts); err != nil {
		t.Fatal(err)
	}
	if _, err := c.LinkSelected(resource, "upload"); err == nil {
		t.Fatal("visitor selection authorized an account resource with same ID")
	}
	if _, err := c.LinkSelected(accounts.Resources[0], "upload"); err != nil {
		t.Fatal(err)
	}
	if _, err := c.LinkSelected(accounts.Resources[0], "download"); err == nil {
		t.Fatal("download granted on an upload-only directory")
	}
}

func TestDeskPause(t *testing.T) {
	for _, mode := range []string{quick, service} {
		t.Run(mode, func(t *testing.T) {
			root := t.TempDir()
			c := testDesk(t, root)
			in, err := c.Profile(mode)
			if err != nil {
				t.Fatal(err)
			}
			in.AutoHost, in.Host, in.Port = false, "127.0.0.1", localDeskSettings(t, c).Port
			in.Resources[0].AllowDownload = true
			login, body := "/api/auth/visit", "{}"
			if mode == service {
				in.Password = "1234"
				in.RemoteAdmin = true
				login, body = "/api/auth/admin-login", `{"username":"admin","password":"1234"}`
			}
			if err := c.Save(in); err != nil {
				t.Fatal(err)
			}
			if err := c.Start(); err != nil {
				t.Fatal(err)
			}
			active := c.State().Settings.Resources[0]
			link, err := c.LinkSelected(active, "upload")
			if err != nil {
				t.Fatal(err)
			}
			info := "/t/" + strings.TrimPrefix(link, "/share/") + "/info"
			check := deskRequests(t, c)
			check(login, body, 200)
			if !strings.Contains(check("/api/dirs", "", 200), `"id":"inbox"`) {
				t.Fatal("active location missing")
			}
			paused := active
			paused.Disabled = true
			edit := c.State().Settings
			edit.Resources = []config.Dir{active, paused}
			if c.Apply(edit) == nil {
				t.Fatal("accepted duplicate ID across paused and active")
			}
			edit.Resources = []config.Dir{paused}
			edit.Resources[0].Path = t.TempDir()
			if c.Apply(edit) == nil {
				t.Fatal("pause retargeted resource")
			}
			edit.Resources[0] = paused
			if err := c.Apply(edit); err != nil {
				t.Fatal(err)
			}
			if _, err := c.LinkSelected(active, "upload"); err == nil {
				t.Fatal("new link issued while paused")
			}
			if !strings.Contains(request(t, c, "GET", info, "", 200), `"valid":false`) {
				t.Fatal("old link still valid while paused")
			}
			if mode == quick {
				check("/api/dirs", "", 401)
				check(login, body, 200)
			}
			if got := check("/api/dirs", "", 200); got != "[]" {
				t.Fatalf("paused resource visible: %s", got)
			}
			if links, err := c.DeskLinks(c.State().ManagementID); err != nil || len(links) != 0 {
				t.Fatalf("paused link in management view: %v %v", links, err)
			}
			if mode == service {
				if got := check("/api/tokens", "", 200); got != "[]" {
					t.Fatalf("paused link in web view: %s", got)
				}
				create := func(d config.Dir, status int) {
					value, _ := json.Marshal(d)
					check("/api/config/resources", string(value), status)
				}
				other := active
				other.Path = t.TempDir()
				create(other, 409)
				other.ID = "new-id"
				create(other, 200)
				other.ID, other.Path = "alias", active.Path
				create(other, 409)
			}
			if err := c.Close(); err != nil {
				t.Fatal(err)
			}
			c = testDesk(t, root)
			edit = c.State().Settings
			n := len(edit.Resources)
			if n == 0 || !config.SameDir(edit.Resources[n-1], paused) || mode == service && (n != 2 || edit.Resources[0].ID != "new-id") {
				t.Fatalf("paused record lost after restart: %+v", edit.Resources)
			}
			if err := c.Start(); err != nil {
				t.Fatal(err)
			}
			if _, ok := c.profiles[mode].Dir(active.ID); ok {
				t.Fatal("paused ID entered active configuration")
			}
			edit = c.State().Settings
			edit.Resources[n-1] = active
			edit.Resources[n-1].Path = t.TempDir()
			if c.Apply(edit) == nil {
				t.Fatal("resume retargeted resource")
			}
			edit.Resources[n-1] = active
			if err := c.Apply(edit); err != nil {
				t.Fatal(err)
			}
			if d, ok := c.profiles[mode].Dir(active.ID); !ok || !config.SameDir(d, active) {
				t.Fatal("permissions not restored")
			}
			if _, err := c.LinkSelected(active, "upload"); err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(request(t, c, "GET", info, "", 200), `"valid":false`) {
				t.Fatal("revoked link revived on resume")
			}
		})
	}
}

func TestDeskApplyBusy(t *testing.T) {
	c := testDesk(t, t.TempDir())
	in := localDeskSettings(t, c)
	if err := c.Save(in); err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	s := c.State()
	link, err := c.Link("inbox", "upload")
	if err != nil {
		t.Fatal(err)
	}
	lease := request(t, c, "POST", "/t/"+strings.TrimPrefix(link, "/share/")+"/upload-lease", `{"fileName":"busy.bin","fileSize":1048576}`, 200)
	var upload struct{ Lease, RawUploadURL string }
	if err := json.Unmarshal([]byte(lease), &upload); err != nil {
		t.Fatal(err)
	}
	addr := strings.TrimPrefix(s.Addresses[0], "http://")
	conn := dialDrain(t, addr)
	if _, err := fmt.Fprintf(conn, "POST %s HTTP/1.1\r\nHost: %s\r\nAuthorization: Bearer %s\r\nContent-Length: 1048576\r\n\r\n%s", upload.RawUploadURL, addr, upload.Lease, strings.Repeat("x", 64<<10)); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for c.State().Active == 0 {
		if time.Now().After(deadline) {
			t.Fatal("upload was not admitted")
		}
		time.Sleep(5 * time.Millisecond)
	}
	in = s.Settings
	in.Access, in.AccessPassword = "password", "1234"
	if err := c.Apply(in); err == nil {
		t.Fatal("accepted a restart during upload")
	}
	if after := c.State(); !after.Running || after.Active == 0 || after.ManagementID != s.ManagementID || after.Settings.Access != "open" {
		t.Fatal("interrupted an active transfer")
	}
}

func TestDeskApplyBindFailure(t *testing.T) {
	c := testDesk(t, t.TempDir())
	in := localDeskSettings(t, c)
	if err := c.Save(in); err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	port, occupied := localPort(t)
	defer occupied.Close()
	in = c.State().Settings
	in.Port, in.Access, in.AccessPassword = port, "password", "1234"
	if err := c.Apply(in); err == nil {
		t.Fatal("ignored bind failure")
	}
	if s := c.State(); s.Running || s.Stopping || s.Settings.Access != "password" || s.Settings.Port != port || s.Error == "" {
		t.Fatalf("incorrect state after bind failure: %+v", s)
	}
	_ = occupied.Close()
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(request(t, c, "GET", "/api/auth/options", "", 200), `"access":"password"`) {
		t.Fatal("restart reused old access policy")
	}
}
