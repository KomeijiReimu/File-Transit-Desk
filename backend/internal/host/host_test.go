package host

import (
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"filetrans-backend/internal/config"
)

func localPort(t *testing.T) (int, net.Listener) {
	t.Helper()
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	return l.Addr().(*net.TCPAddr).Port, l
}

func newHost(t *testing.T, dir string) *Controller {
	t.Helper()
	c, err := New(dir)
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

func request(t *testing.T, c *Controller, method, path, body string, status int) string {
	t.Helper()
	state := c.State()
	if len(state.Addresses) != 1 || !strings.HasPrefix(state.Addresses[0], "http://127.0.0.1:") {
		t.Fatalf("unexpected addresses: %v", state.Addresses)
	}
	req, err := http.NewRequest(method, state.Addresses[0]+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Close = true
	client := &http.Client{Timeout: 5 * time.Second}
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	b, err := io.ReadAll(res.Body)
	if err != nil || res.StatusCode != status {
		t.Fatalf("%s: %d %s %v", path, res.StatusCode, b, err)
	}
	return string(b)
}

func stop(t *testing.T, c *Controller) {
	t.Helper()
	done := c.run.done
	if err := c.Stop(); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("drain timed out")
	}
	if s := c.State(); s.Error != "" || s.Running || s.Stopping || len(s.Addresses) != 0 {
		t.Fatalf("unexpected stopped state: %+v", s)
	}
}

func TestQuickHost(t *testing.T) {
	root := t.TempDir()
	c := newHost(t, filepath.Join(root, "app"))
	s := c.State()
	if s.AdminConfigured || s.GuestEnabled || s.Settings.Mode != quick || s.Settings.Host != "127.0.0.1" || len(s.Settings.Resources) != 1 || s.Settings.Resources[0].AllowDownload || !s.Settings.Resources[0].AllowUpload {
		t.Fatalf("unexpected defaults: %+v", s)
	}
	file := filepath.Join(root, "note.txt")
	if err := os.WriteFile(file, []byte("test"), 0600); err != nil {
		t.Fatal(err)
	}
	port, occupied := localPort(t)
	defer occupied.Close()
	in := s.Settings
	in.Port = port
	in.Resources = append(in.Resources, config.Dir{Type: "file", Path: file, AllowDownload: true})
	if err := c.Save(in); err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err == nil || c.State().Running {
		t.Fatal("occupied port accepted")
	}
	_ = occupied.Close()
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	if err := c.Save(in); err == nil {
		t.Fatal("save while running")
	}
	request(t, c, "GET", "/api/health", "", 200)
	request(t, c, "GET", "/API/dirs/", "", 404)
	request(t, c, "GET", "/files", "", 404)
	for _, route := range []string{"admin-login", "login", "register", "account-login"} {
		request(t, c, "POST", "/api/auth/"+route, "{}", 404)
	}
	if _, err := c.Link("inbox", "download"); err == nil {
		t.Fatal("directory download allowed")
	}
	stale := c.State().Settings.Resources[0]
	stale.Path = t.TempDir()
	if _, err := c.LinkSelected(stale, "upload"); err == nil {
		t.Fatal("issued link for changed location with same ID")
	}
	var issued int
	if err := c.run.store.DB.QueryRow("SELECT count(*) FROM tokens").Scan(&issued); err != nil || issued != 0 {
		t.Fatalf("tokens after stale selection: %d, err=%v", issued, err)
	}
	link, err := c.Link("inbox", "upload")
	if err != nil || !strings.HasPrefix(link, "/share/") {
		t.Fatalf("upload link: %s %v", link, err)
	}
	info := "/t/" + strings.TrimPrefix(link, "/share/") + "/info"
	if !strings.Contains(request(t, c, "GET", info, "", 200), `"valid":true`) {
		t.Fatal("invalid upload token")
	}
	fileID := c.State().Settings.Resources[1].ID
	link, err = c.Link(fileID, "download")
	if err != nil {
		t.Fatal(err)
	}
	fileInfo := request(t, c, "GET", "/t/"+strings.TrimPrefix(link, "/share/")+"/info", "", 200)
	if !strings.Contains(fileInfo, `"path":"note.txt"`) || !strings.Contains(fileInfo, `"fileSize":4`) || strings.Contains(fileInfo, root) {
		t.Fatal("missing or overexposed file metadata")
	}
	lease := request(t, c, "POST", "/t/"+strings.TrimPrefix(link, "/share/")+"/download-lease", "", 200)
	var download struct {
		URL string `json:"url"`
	}
	if err := json.Unmarshal([]byte(lease), &download); err != nil || !strings.HasPrefix(download.URL, "/t/") {
		t.Fatalf("missing public download lease: %s %v", lease, err)
	}
	if got := request(t, c, "GET", download.URL, "", 200); got != "test" {
		t.Fatalf("download: %q", got)
	}
	stop(t, c)
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(request(t, c, "GET", info, "", 200), `"valid":false`) {
		t.Fatal("quick token survived restart")
	}
}

func TestHostProfiles(t *testing.T) {
	root := t.TempDir()
	c := newHost(t, root)
	q := c.State().Settings
	server, err := c.Profile(service)
	if err != nil || server.Resources[0].Path == q.Resources[0].Path {
		t.Fatal("profiles share inbox")
	}
	port, l := localPort(t)
	_ = l.Close()
	server.Port = port
	server.Password = ""
	if err := c.Save(server); err == nil || c.State().AdminConfigured {
		t.Fatal("missing initial password accepted")
	}
	server.Password, server.GuestPassword = "1234", "5678"
	if err := c.Save(server); err != nil {
		t.Fatal(err)
	}
	s := c.State()
	state, _ := json.Marshal(s)
	if !s.AdminConfigured || !s.GuestEnabled || strings.Contains(string(state), `"password"`) || strings.Contains(string(state), `"guestPassword"`) || strings.Contains(string(state), "argon2") {
		t.Fatal("bad credential state")
	}
	for _, name := range []string{"config.yaml", "settings.yaml", "host.yaml"} {
		data, err := os.ReadFile(filepath.Join(root, "private", name))
		if err != nil || strings.Contains(string(data), "password: 1234") || strings.Contains(string(data), "password: 5678") || strings.Contains(string(data), "argon2id") != (name == "config.yaml") {
			t.Fatalf("credential storage: %s %v", name, err)
		}
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	request(t, c, "POST", "/api/auth/admin-login", `{"username":"admin","password":"1234"}`, 200)
	request(t, c, "POST", "/api/auth/account-login", `{"username":"guest","password":"5678"}`, 200)
	stop(t, c)
	next := c.State().Settings
	next.Password, next.DisableGuest = "Replaced-pass-123", true
	if err := c.Save(next); err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	var sessions int
	if err := c.run.store.DB.QueryRow(`SELECT COUNT(*) FROM sessions`).Scan(&sessions); err != nil || sessions != 0 {
		t.Fatalf("sessions retained: %d %v", sessions, err)
	}
	stop(t, c)
	if err := c.Save(q); err != nil {
		t.Fatal(err)
	}
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	c = newHost(t, root)
	if state := c.State(); state.Settings.Mode != quick || !state.AdminConfigured || state.GuestEnabled {
		t.Fatalf("mode switch: %+v", state)
	}
	if serviceProfile, _ := c.Profile(service); serviceProfile.Port != port || serviceProfile.Resources[0].Path != server.Resources[0].Path {
		t.Fatal("service settings lost")
	}
}

func TestHostHeadlessProfile(t *testing.T) {
	root := t.TempDir()
	c := newHost(t, root)
	if err := c.StartService(); err == nil || c.State().Running {
		t.Fatal("started without an administrator")
	}
	q := c.State().Settings
	s, err := c.Profile(service)
	if err != nil {
		t.Fatal(err)
	}
	port, occupied := localPort(t)
	defer occupied.Close()
	s.Port, s.Password = port, "Host-test-12345"
	if err := c.Save(s); err != nil {
		t.Fatal(err)
	}
	if err := c.Save(q); err != nil {
		t.Fatal(err)
	}
	if err := c.StartService(); err == nil || c.State().Settings.Mode != quick {
		t.Fatal("failed bind changed desktop mode or fell back to quick share")
	}
	_ = occupied.Close()
	if err := c.StartService(); err != nil {
		t.Fatal(err)
	}
	if got := c.State().Settings; got.Mode != service || got.Port != port || got.Resources[0].Path != s.Resources[0].Path {
		t.Fatal("headless server selected the wrong profile")
	}
	request(t, c, "GET", "/api/health/ready", "", 200)
	if _, err := c.LinkSelected(c.State().Settings.Resources[0], "upload"); err == nil {
		t.Fatal("quick link issued for a long-running service")
	}
	stop(t, c)
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	if next := newHost(t, root).State(); next.Settings.Mode != quick || !next.AdminConfigured {
		t.Fatal("headless launch modified desktop preferences")
	}
}

func TestHostResourceBoundary(t *testing.T) {
	root := t.TempDir()
	c := newHost(t, filepath.Join(root, "app"))
	in := c.State().Settings
	if err := c.Save(in); err != nil {
		t.Fatal(err)
	}
	bad := []string{root, c.private, c.profilePath(), filepath.VolumeName(root) + string(filepath.Separator)}
	alias := filepath.Join(root, "alias")
	if os.Symlink(c.private, alias) == nil {
		bad = append(bad, alias)
	}
	hardlink := filepath.Join(root, "linked-profile")
	if os.Link(c.profilePath(), hardlink) == nil {
		bad = append(bad, hardlink)
	}
	for _, path := range bad {
		in.Resources[0].Path = path
		if path == c.profilePath() || path == hardlink {
			in.Resources[0].Type = config.ResourceFile
			in.Resources[0].AllowUpload, in.Resources[0].AllowDownload = false, true
		} else {
			in.Resources[0].Type = config.ResourceDirectory
			in.Resources[0].AllowUpload, in.Resources[0].AllowDownload = true, false
		}
		if err := c.Save(in); err == nil {
			t.Fatalf("unsafe resource accepted: %s", path)
		}
	}
	if err := c.Save(c.State().Settings); err != nil || c.State().Error != "" {
		t.Fatalf("save retry: %v", err)
	}
}

func TestHostBrokenProfile(t *testing.T) {
	for _, file := range []string{"config.yaml", "settings.yaml", "host.yaml"} {
		t.Run(file, func(t *testing.T) {
			root := t.TempDir()
			dir := filepath.Join(root, "private")
			if err := os.Mkdir(dir, 0700); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(dir, file)
			const broken = "admin: ["
			if err := os.WriteFile(path, []byte(broken), 0600); err != nil {
				t.Fatal(err)
			}
			c := newHost(t, root)
			s := c.State()
			if s.Error == "" || s.Settings.Mode != quick {
				t.Fatalf("missing recovery state: %+v", s)
			}
			in := s.Settings
			in.Mode, in.Password = service, "Host-test-12345"
			if err := c.Save(in); err == nil {
				t.Fatal("allowed replacing a broken profile")
			}
			if err := c.StartService(); err == nil || c.State().Running {
				t.Fatal("headless launch ignored a damaged profile")
			}
			port, l := localPort(t)
			_ = l.Close()
			in = s.Settings
			in.Port = port
			if err := c.Save(in); err != nil {
				t.Fatal(err)
			}
			if err := c.Start(); err != nil {
				t.Fatal(err)
			}
			request(t, c, "GET", "/api/health", "", 200)
			if err := c.Close(); err != nil {
				t.Fatal(err)
			}
			if data, err := os.ReadFile(path); err != nil || string(data) != broken {
				t.Fatalf("modified broken profile: %v", err)
			}
		})
	}
}
