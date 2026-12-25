package host

import (
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/security"
	"filetrans-backend/internal/server"
	"filetrans-backend/internal/store"
)

func localAdminSettings(t *testing.T, c *Controller) Settings {
	t.Helper()
	in, err := c.Profile(service)
	if err != nil {
		t.Fatal(err)
	}
	in.AutoHost, in.Host, in.Port = false, "127.0.0.1", localDeskSettings(t, c).Port
	return in
}

func TestLocalAdminAccountService(t *testing.T) {
	root := t.TempDir()
	c := testDesk(t, root)
	if err := c.StartService(); err == nil {
		t.Fatal("started an unconfigured account service")
	}
	in := localAdminSettings(t, c)
	in.RegistrationEnabled, in.RegistrationApprovalRequired = true, false
	in.RemoteAdmin = true
	if err := c.Save(in); err == nil {
		t.Fatal("enabled remote administration without an initial password")
	}
	in.RemoteAdmin = false
	if err := c.Save(in); err != nil {
		t.Fatal(err)
	}
	hash := c.profiles[service].Auth.Admin.PasswordHash
	p, err := config.LoadHostProfile(c.profilePath())
	if err != nil || !p.AdminLocalOnly || p.RemoteAdmin == nil || *p.RemoteAdmin || security.Validate(hash) != nil {
		t.Fatalf("invalid local bootstrap: %v", err)
	}
	s := c.State()
	data, err := json.Marshal(s)
	if err != nil || s.AdminConfigured || s.Settings.Password != "" || s.Settings.RemoteAdmin || strings.Contains(string(data), hash) {
		t.Fatal("generated credential exposed as a user password")
	}
	if err := c.Save(s.Settings); err != nil || c.profiles[service].Auth.Admin.PasswordHash != hash {
		t.Fatalf("unrelated save rotated the generated credential: %v", err)
	}
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	c = testDesk(t, root)
	s = c.State()
	if s.Error != "" || s.AdminConfigured || s.Settings.RemoteAdmin || !s.Settings.RegistrationEnabled || !c.disk.AdminLocalOnly {
		t.Fatal("local account policy not restored")
	}
	if err := c.DeskAccount(s.ManagementID, server.DeskAccountChange{Action: "create", Username: "offline", Password: "account-password"}); err != nil {
		t.Fatal(err)
	}
	if err := c.StartService(); err != nil {
		t.Fatal(err)
	}
	request(t, c, "POST", "/api/auth/account-login", `{"username":"offline","password":"account-password"}`, 200)
	request(t, c, "POST", "/api/auth/register", `{"username":"signup","password":"account-password"}`, 201)
	request(t, c, "POST", "/api/auth/account-login", `{"username":"signup","password":"account-password"}`, 200)
	const login = `{"username":"admin","password":"new-admin-pass"}`
	request(t, c, "POST", "/api/auth/admin-login", login, 403)
	s = c.State()
	in = s.Settings
	in.RemoteAdmin = true
	for _, password := range []string{"", "   "} {
		in.Password = password
		if err := c.Apply(in); err == nil || c.State().ManagementID != s.ManagementID {
			t.Fatal("invalid remote enablement accepted or interrupted service")
		}
	}
	in.Password = "new-admin-pass"
	if err := c.Apply(in); err != nil {
		t.Fatal(err)
	}
	userHash := c.profiles[service].Auth.Admin.PasswordHash
	if !c.State().AdminConfigured || c.disk.AdminLocalOnly || userHash == hash {
		t.Fatal("explicit administrator password not installed")
	}
	request(t, c, "POST", "/api/auth/admin-login", login, 200)
	in = c.State().Settings
	in.RemoteAdmin = false
	if err := c.Apply(in); err != nil {
		t.Fatal(err)
	}
	request(t, c, "POST", "/api/auth/admin-login", login, 403)
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	c = testDesk(t, root)
	in = c.State().Settings
	if in.RemoteAdmin || !c.State().AdminConfigured || c.disk.AdminLocalOnly || c.profiles[service].Auth.Admin.PasswordHash != userHash {
		t.Fatal("disabling remote administration replaced the user's password")
	}
	in.RemoteAdmin = true
	if err := c.Save(in); err != nil {
		t.Fatal(err)
	}
	if err := c.StartService(); err != nil {
		t.Fatal(err)
	}
	request(t, c, "POST", "/api/auth/admin-login", login, 200)
}

func TestLocalAdminPolicyRollback(t *testing.T) {
	c := testDesk(t, t.TempDir())
	if err := c.Save(localAdminSettings(t, c)); err != nil {
		t.Fatal(err)
	}
	before := c.State().Settings
	hash := c.profiles[service].Auth.Admin.PasswordHash
	st := hostDB(t, c)
	// Fail after both the bootstrap and the policy file have been published.
	if _, err := st.DB.Exec(`CREATE TRIGGER fail_admin_commit BEFORE INSERT ON host_commit BEGIN SELECT RAISE(ABORT,'injected'); END`); err != nil {
		t.Fatal(err)
	}
	in := before
	in.Password, in.RemoteAdmin = "new-admin-pass", true
	if err := c.Save(in); err == nil {
		t.Fatal("commit failure ignored")
	}
	p, err := config.LoadHostProfile(c.profilePath())
	if err != nil || !p.AdminLocalOnly || p.RemoteAdmin == nil || *p.RemoteAdmin {
		t.Fatalf("profile not rolled back: %v", err)
	}
	cfg, err := config.Load(c.bootstrap())
	if err != nil || cfg.Auth.Admin.PasswordHash != hash {
		t.Fatalf("bootstrap not rolled back: %v", err)
	}
	if got := c.State(); got.AdminConfigured || got.Settings.RemoteAdmin || got.Settings.Revision != before.Revision || !c.disk.AdminLocalOnly {
		t.Fatal("failed save changed the live administrator policy")
	}
}

func TestLocalAdminPolicyConflicts(t *testing.T) {
	path := filepath.Join(t.TempDir(), "host.yaml")
	const profile = "mode: server\nhost: 127.0.0.1\nport: 8080\nresources: []\nadmin_local_only: true\n"
	for _, remote := range []string{"", "remote_admin: true\n", "remote_admin: null\n"} {
		if err := os.WriteFile(path, []byte(profile+remote), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := config.LoadHostProfile(path); !errors.Is(err, config.ErrInvalidConfig) {
			t.Fatalf("accepted conflicting remote policy %q: %v", remote, err)
		}
	}
}

func TestLocalAdminOfflineDisableRevokesAccess(t *testing.T) {
	c := testDesk(t, t.TempDir())
	in := localAdminSettings(t, c)
	in.Password, in.GuestPassword, in.RemoteAdmin = "admin-password", "guest-password", true
	in.Resources[0].AllowDownload = true
	if err := os.WriteFile(filepath.Join(in.Resources[0].Path, "test.txt"), []byte("content"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := c.Save(in); err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	admin, user := deskRequests(t, c), deskRequests(t, c)
	admin("/api/auth/admin-login", `{"username":"admin","password":"admin-password"}`, 200)
	user("/api/auth/account-login", `{"username":"guest","password":"guest-password"}`, 200)
	download := func(do func(string, string, int) string) string {
		t.Helper()
		var out struct{ URL string }
		body := do("/api/files/download-lease", `{"dirId":"inbox","path":"test.txt"}`, 200)
		if json.Unmarshal([]byte(body), &out) != nil || out.URL == "" {
			t.Fatal("missing download lease")
		}
		return out.URL
	}
	adminDownload, userDownload := download(admin), download(user)
	type upload struct{ Lease, OperationToken string }
	issue := func(body string) upload {
		t.Helper()
		var out upload
		if json.Unmarshal([]byte(body), &out) != nil || out.Lease == "" || out.OperationToken == "" {
			t.Fatal("missing upload credentials")
		}
		return out
	}
	const file = `{"dirId":"inbox","fileName":"up.txt","fileSize":1}`
	adminUpload := issue(admin("/api/files/upload-lease", file, 200))
	userUpload := issue(user("/api/files/upload-lease", file, 200))
	link, err := c.Link("inbox", "upload")
	if err != nil {
		t.Fatal(err)
	}
	public := "/t/" + strings.TrimPrefix(link, "/share/")
	publicUpload := issue(request(t, c, "POST", public+"/upload-lease", `{"fileName":"public.txt","fileSize":1}`, 200))
	checkUpload := func(st *store.Store, cred upload, want error) {
		t.Helper()
		if _, err := st.UploadLeaseByHash(security.HashToken(cred.Lease)); !errors.Is(err, want) {
			t.Errorf("upload lease: got %v, want %v", err, want)
		}
		if _, err := st.UploadOperation(security.HashToken(cred.OperationToken)); !errors.Is(err, want) {
			t.Errorf("operation: got %v, want %v", err, want)
		}
	}
	stop(t, c)
	in = c.State().Settings
	in.RemoteAdmin = false
	st := hostDB(t, c)
	if _, err := st.DB.Exec(`CREATE TRIGGER reject_disable BEFORE INSERT ON host_commit BEGIN SELECT RAISE(ABORT,'injected'); END`); err != nil {
		t.Fatal(err)
	}
	if err := c.Save(in); err == nil || !c.State().Settings.RemoteAdmin {
		t.Fatal("failed to roll back disabling web administration")
	}
	checkAdmin := func(want int) {
		t.Helper()
		var sessions, downloads int
		if err := st.DB.QueryRow(`SELECT (SELECT COUNT(*) FROM sessions WHERE role='admin'),
			(SELECT COUNT(*) FROM download_leases WHERE role='admin')`).Scan(&sessions, &downloads); err != nil || sessions != want || downloads != want {
			t.Errorf("administrator grants: %d sessions, %d downloads, want %d each: %v", sessions, downloads, want, err)
		}
	}
	checkAdmin(1)
	checkUpload(st, adminUpload, nil)
	if _, err := st.DB.Exec(`DROP TRIGGER reject_disable`); err != nil {
		t.Fatal(err)
	}
	if err := c.Save(in); err != nil {
		t.Fatal(err)
	}
	checkAdmin(0)
	checkUpload(st, adminUpload, sql.ErrNoRows)
	if err := st.DB.Close(); err != nil {
		t.Fatal(err)
	}
	// Re-enable without a password change or any start in the disabled state.
	in = c.State().Settings
	in.RemoteAdmin = true
	if err := c.Save(in); err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	admin("/api/auth/me", "", 401)
	request(t, c, "GET", adminDownload, "", 401)
	checkUpload(c.run.store, adminUpload, sql.ErrNoRows)
	user("/api/auth/me", "", 200)
	request(t, c, "GET", userDownload, "", 200)
	checkUpload(c.run.store, userUpload, nil)
	checkUpload(c.run.store, publicUpload, nil)
	if info := request(t, c, "GET", public+"/info", "", 200); !strings.Contains(info, `"valid":true`) {
		t.Fatal("public link unexpectedly invalidated")
	}
}

func TestLocalAdminNameConflict(t *testing.T) {
	c := testDesk(t, t.TempDir())
	in := localAdminSettings(t, c)
	in.Password, in.RemoteAdmin = "admin-password", true
	if err := c.Save(in); err != nil {
		t.Fatal(err)
	}
	if err := c.DeskAccount(c.State().ManagementID, server.DeskAccountChange{Action: "create", Username: "alice", Password: "user-password"}); err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	web := deskRequests(t, c)
	web("/api/auth/admin-login", `{"username":"admin","password":"admin-password"}`, 200)
	u, err := c.run.store.AccountByUsername("alice")
	if err != nil {
		t.Fatal(err)
	}
	before := c.State()
	in = before.Settings
	in.Username, in.RemoteAdmin = "  ALIce ", false
	if err := c.Apply(in); err == nil {
		t.Fatal("accepted a case-insensitive administrator name collision")
	}
	if got := c.State(); !got.Running || got.ManagementID != before.ManagementID || got.Settings.Revision != before.Settings.Revision {
		t.Fatal("a predictable name conflict interrupted the service")
	}
	web("/api/auth/me", "", 200)
	stop(t, c)
	for _, action := range []string{"disable", "delete"} {
		s := c.State()
		if err := c.DeskAccount(s.ManagementID, server.DeskAccountChange{Action: action, ID: u.ID}); err != nil {
			t.Fatal(err)
		}
		// Stopped saves have no live-store preflight: the transaction must
		// reject conflicts even for identities retained after deletion.
		in = s.Settings
		in.Username, in.RemoteAdmin = "Alice", false
		if err := c.Save(in); err == nil {
			t.Fatalf("accepted a reserved ordinary username after %s", action)
		}
		if got := c.State(); got.Settings.Username != "admin" || !got.Settings.RemoteAdmin {
			t.Fatal("failed rename published its access policy")
		}
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	web("/api/auth/me", "", 200)
}

func TestLocalAdminHistoricalNameCollision(t *testing.T) {
	c := testDesk(t, t.TempDir())
	in := localAdminSettings(t, c)
	in.Username, in.Password, in.RemoteAdmin = "ALIce", "admin-password", true
	in.GuestPassword = "guest-password"
	if err := c.Save(in); err != nil {
		t.Fatal(err)
	}
	if err := c.DeskAccount(c.State().ManagementID, server.DeskAccountChange{Action: "create", Username: "alice", Password: "user-password"}); err == nil {
		t.Fatal("ordinary account creation took the administrator name")
	}
	// Simulate a database saved by a version that allowed the collision.
	st := hostDB(t, c)
	hash, err := security.Hash([]byte("user-password"))
	if err != nil {
		t.Fatal(err)
	}
	u, err := st.CreateAccount("alice", "Alice", hash, "active")
	if err != nil {
		t.Fatal(err)
	}
	if err := st.DB.Close(); err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	const adminLogin = `{"username":"ALIce","password":"admin-password"}`
	const userLogin = `{"username":"alice","password":"user-password"}`
	request(t, c, "POST", "/api/auth/admin-login", adminLogin, 200)
	user := deskRequests(t, c)
	user("/api/auth/account-login", userLogin, 200)
	in = c.State().Settings
	in.RemoteAdmin = false
	if err := c.Apply(in); err != nil {
		t.Fatal(err)
	}
	request(t, c, "POST", "/api/auth/admin-login", adminLogin, 403)
	user("/api/auth/me", "", 200)
	id := c.State().ManagementID
	page, err := c.DeskAccounts(id, 1)
	if err != nil || page.HostGuestID == 0 || page.Total != 2 {
		t.Fatal("expected a managed guest and one ordinary account")
	}
	if err := c.DeskAccount(id, server.DeskAccountChange{Action: "disable", ID: page.HostGuestID}); err == nil {
		t.Fatal("managed guest was editable by ID")
	}
	if err := c.DeskAccount(id, server.DeskAccountChange{Action: "disable", ID: u.ID}); err != nil {
		t.Fatalf("administrator name blocked the ordinary account: %v", err)
	}
	user("/api/auth/me", "", 401)
	stop(t, c)
	in = c.State().Settings
	in.RemoteAdmin = true
	if err := c.Save(in); err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	request(t, c, "POST", "/api/auth/admin-login", adminLogin, 200)
	request(t, c, "POST", "/api/auth/account-login", userLogin, 403)
}
