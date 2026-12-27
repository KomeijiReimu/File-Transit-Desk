package host

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"filetrans-backend/internal/config"
)

func TestDeskRevisionWebEdit(t *testing.T) {
	c := testDesk(t, t.TempDir())
	visitor := c.State().Settings
	account, err := c.Profile(service)
	if err != nil || account.Revision == "" || visitor.Revision == "" || account.Revision == visitor.Revision {
		t.Fatalf("missing or cross-domain revision: %v", err)
	}
	account.Host, account.AutoHost, account.Port = "127.0.0.1", false, localDeskSettings(t, c).Port
	account.Password = "1234"
	account.RemoteAdmin = true
	wrong := account
	wrong.Revision = visitor.Revision
	if err := c.Save(wrong); !errors.Is(err, errSettingsChanged) {
		t.Fatalf("wrong mode accepted: %v", err)
	}
	if err := c.Save(account); err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	before := c.State()
	draft, err := c.Profile(service)
	if err != nil || draft.Revision != before.Settings.Revision || draft.Revision != c.State().Settings.Revision {
		t.Fatalf("polling changed revision: %v", err)
	}
	web := deskHTTP(t, c)
	web("POST", "/api/auth/admin-login", `{"username":"admin","password":"1234"}`, 200)
	web("PUT", "/api/config/accounts", `{"registrationEnabled":true,"registrationApprovalRequired":false,"totpEnabled":false}`, 200)
	policy := c.State()
	if !policy.Settings.RegistrationEnabled || policy.Settings.RegistrationApprovalRequired || policy.Settings.Revision == draft.Revision {
		t.Fatal("web account policy missing from live snapshot")
	}
	if !errors.Is(c.Apply(draft), errSettingsChanged) || c.State().ManagementID != before.ManagementID {
		t.Fatal("stale local save overwrote the web policy or stopped the service")
	}
	draft = policy.Settings
	web("DELETE", "/api/config/resources/inbox", "", 200)
	updated := c.State()
	if updated.ManagementID != before.ManagementID || updated.Settings.Revision == draft.Revision || len(updated.Settings.Resources) != 0 {
		t.Fatal("web edit not reflected in the running snapshot")
	}
	draft.UploadMaxMB, draft.UploadMaxFileMB = 100, 10
	if err := c.Apply(draft); !errors.Is(err, errSettingsChanged) {
		t.Fatalf("stale editor overwrote web removal: %v", err)
	}
	if after := c.State(); !after.Running || after.ManagementID != updated.ManagementID || after.Settings.Revision != updated.Settings.Revision {
		t.Fatal("a rejected edit stopped or changed the service")
	}
	if got := web("GET", "/api/dirs", "", 200); got != "[]" {
		t.Fatalf("removed location restored: %s", got)
	}
	fresh := updated.Settings
	fresh.UploadMaxMB, fresh.UploadMaxFileMB = 100, 10
	if err := c.Apply(fresh); err != nil {
		t.Fatal(err)
	}
	if got := c.State().Settings; got.UploadMaxMB != 100 || got.UploadMaxFileMB != 10 || len(got.Resources) != 0 || got.Revision == fresh.Revision || !got.RegistrationEnabled || got.RegistrationApprovalRequired {
		t.Fatal("fresh edit was not published")
	}
}

func TestDeskAccountPolicy(t *testing.T) {
	root := t.TempDir()
	c := testDesk(t, root)
	in, err := c.Profile(service)
	if err != nil || in.RemoteAdmin || in.RegistrationEnabled || in.TOTPEnabled || in.TOTPConfigured {
		t.Fatalf("wrong defaults: %+v %v", in, err)
	}
	in.Password, in.Host, in.AutoHost, in.Port = "1234", "127.0.0.1", false, localDeskSettings(t, c).Port
	in.TOTPConfigured, in.TOTPEnabled = true, true
	if err := c.Save(in); err == nil || c.State().AdminConfigured {
		t.Fatal("accepted TOTP without a configured secret")
	}
	in.TOTPEnabled = false
	if err := c.Save(in); !errors.Is(err, errSettingsChanged) {
		t.Fatal("accepted forged pairing state")
	}
	in.TOTPConfigured = false
	in.RegistrationEnabled, in.RegistrationApprovalRequired = true, true
	if err := c.Save(in); err != nil {
		t.Fatal(err)
	}
	if s := c.State().Settings; s.RemoteAdmin || s.TOTPConfigured || !s.RegistrationEnabled || !s.RegistrationApprovalRequired {
		t.Fatalf("account policy not saved: %+v", s)
	}
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	p, err := config.LoadHostProfile(c.profilePath())
	if err != nil || p.RemoteAdmin == nil || *p.RemoteAdmin {
		t.Fatal("explicit opt-out lost")
	}
	data, err := os.ReadFile(filepath.Join(root, "private", "settings.yaml"))
	if err != nil || strings.Contains(string(data), "remote_admin") {
		t.Fatal("remote policy leaked into web-editable configuration")
	}
	const login = `{"username":"admin","password":"1234"}`
	c = testDesk(t, root)
	if err := c.StartService(); err != nil {
		t.Fatal(err)
	}
	request(t, c, "POST", "/api/auth/admin-login", login, 403)
	in = c.State().Settings
	in.RemoteAdmin = true
	if err := c.Apply(in); err != nil {
		t.Fatal(err)
	}
	request(t, c, "POST", "/api/auth/admin-login", login, 200)
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	// The secret is provisioned outside of the local editor. Only expose
	// whether one exists, and preserve it when enabling TOTP from the desk.
	const secret = "JBSWY3DPEHPK3PXP"
	cfg, err := config.Load(c.bootstrap())
	if err != nil {
		t.Fatal(err)
	}
	cfg.Auth.TOTPSecret = secret
	if err := config.SaveHostConfig(c.bootstrap(), cfg, false); err != nil {
		t.Fatal(err)
	}
	c = testDesk(t, root)
	in = c.State().Settings
	if !in.RemoteAdmin || !in.TOTPConfigured || in.TOTPEnabled {
		t.Fatal("incorrect saved access policy")
	}
	in.TOTPEnabled = true
	if err := c.Save(in); err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	s := c.State()
	state, err := json.Marshal(s)
	if err != nil || !s.Settings.TOTPConfigured || !s.Settings.TOTPEnabled || strings.Contains(string(state), secret) {
		t.Fatal("invalid public TOTP state")
	}
}

func TestDeskRevisionLifecycle(t *testing.T) {
	root := t.TempDir()
	c := testDesk(t, root)
	in := localDeskSettings(t, c)
	in.Resources = nil
	in.Access, in.AccessPassword = "password", "1234"
	if err := c.Save(in); err != nil {
		t.Fatal(err)
	}
	first := c.State().Settings
	if first.Revision == "" || first.AccessPassword != "" {
		t.Fatal("missing revision or leaked password")
	}
	rotate := first
	rotate.AccessPassword = "5678"
	if err := c.Save(rotate); err != nil {
		t.Fatal(err)
	}
	second := c.State().Settings
	if second.Revision == first.Revision || !errors.Is(c.Save(rotate), errSettingsChanged) {
		t.Fatal("stale password edit survived a credential-only change")
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	running := c.State().Settings
	if running.Revision == second.Revision || !errors.Is(c.Apply(second), errSettingsChanged) {
		t.Fatal("stopped draft accepted by a running service")
	}
	stop(t, c)
	stopped := c.State().Settings
	if stopped.Revision == running.Revision || stopped.Revision == second.Revision {
		t.Fatal("reused a previous management generation")
	}
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(c.profilePath())
	if err != nil || strings.Contains(string(data), "revision") || strings.Contains(string(data), first.Revision) {
		t.Fatalf("unexpected saved revision: %v", err)
	}
	for _, destination := range []string{root, t.TempDir()} {
		if destination != root {
			private := filepath.Join(destination, "private")
			if err := os.Mkdir(private, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(private, "host.yaml"), data, 0600); err != nil {
				t.Fatal(err)
			}
		}
		c = testDesk(t, destination)
		if !errors.Is(c.Save(stopped), errSettingsChanged) {
			t.Fatal("accepted draft from a previous controller")
		}
		legacy := stopped
		legacy.Revision = ""
		if err := c.Save(legacy); err != nil {
			t.Fatalf("legacy payload rejected: %v", err)
		}
		if err := c.Close(); err != nil {
			t.Fatal(err)
		}
	}
}
