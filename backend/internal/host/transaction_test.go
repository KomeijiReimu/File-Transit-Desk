package host

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/store"
)

func hostDB(t *testing.T, c *Controller) *store.Store {
	t.Helper()
	st, err := store.Open(c.profiles[service].Database.Path, 100)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.DB.Close() })
	return st
}

func TestHostSaveRollbackAndExplicitEmpty(t *testing.T) {
	root := t.TempDir()
	c := newHost(t, root)
	in, _ := c.Profile(service)
	in.Password, in.GuestPassword = "Initial-secret-123", "Guest-initial-123"
	if err := c.Save(in); err != nil {
		t.Fatal(err)
	}
	admin := c.profiles[service].Auth.Admin
	q, _ := c.Profile(quick)
	q.Resources = []config.Dir{}
	if err := c.Save(q); err != nil {
		t.Fatal(err)
	}
	st := hostDB(t, c)
	guest, err := st.AccountByUsername("guest")
	if err != nil {
		t.Fatal(err)
	}
	if err := st.CreateSession("old-admin", time.Now().Add(time.Hour), "admin", "admin"); err != nil {
		t.Fatal(err)
	}
	if err := st.CreateTokenLimited(&store.Token{Hash: "old-token", Type: "upload", DirID: "inbox"}, 100); err != nil {
		t.Fatal(err)
	}
	// The marker is inserted after all three files are published. Force that
	// last write to fail so the ordinary error path must restore every layer.
	if _, err := st.DB.Exec(`CREATE TRIGGER fail_host_commit BEFORE INSERT ON host_commit BEGIN SELECT RAISE(ABORT,'injected'); END`); err != nil {
		t.Fatal(err)
	}
	in.Resources = []config.Dir{}
	in.Password, in.GuestPassword = "Changed-secret-123", "Guest-changed-123"
	in.Port++
	if err := c.Save(in); err == nil {
		t.Fatal("injected failure was ignored")
	}
	if c.State().Settings.Mode != quick || c.profiles[service].Auth.Admin != admin {
		t.Fatal("failed save changed current profile")
	}
	if got, err := st.AccountByUsername("guest"); err != nil || got.PasswordHash != guest.PasswordHash || got.AuthVersion != guest.AuthVersion {
		t.Fatal("guest changed on rollback")
	}
	if _, err := st.Session("old-admin"); err != nil {
		t.Fatalf("admin session revoked: %v", err)
	}
	var revoked bool
	if err := st.DB.QueryRow(`SELECT revoked FROM tokens WHERE token_hash='old-token'`).Scan(&revoked); err != nil || revoked {
		t.Fatalf("token revoked: %v", err)
	}
	if _, err := st.DB.Exec(`DROP TRIGGER fail_host_commit`); err != nil {
		t.Fatal(err)
	}
	_ = st.DB.Close()
	_ = c.Close()
	c = newHost(t, root)
	if c.State().Settings.Mode != quick || c.profiles[service].Auth.Admin != admin || len(c.profiles[service].Resources()) != 1 {
		t.Fatal("restart observed partial save")
	}
	if err := c.Save(in); err != nil {
		t.Fatal(err)
	}
	if len(c.State().Settings.Resources) != 0 {
		t.Fatal("restored stale resources when both lists were explicitly empty")
	}
	_ = c.Close()
	c = newHost(t, root)
	if s := c.State(); s.Settings.Mode != service || s.Settings.Port != in.Port || len(s.Settings.Resources) != 0 || c.profiles[service].Auth.Admin == admin {
		t.Fatal("retry not persisted")
	}
}

func TestHostInterruptedSave(t *testing.T) {
	root := t.TempDir()
	c := newHost(t, root)
	if _, err := config.BeginHostSave(c.private, "first"); err != nil {
		t.Fatal(err)
	}
	_ = hostDB(t, c).DB.Close()
	if err := os.WriteFile(c.bootstrap(), []byte("incomplete"), 0600); err != nil {
		t.Fatal(err)
	}
	_ = c.Close() // no SQLite commit: an interrupted first save must leave no service profile
	c = newHost(t, root)
	if s := c.State(); s.Error != "" || s.AdminConfigured {
		t.Fatalf("first save recovery: %+v", s)
	}
	if _, err := os.Stat(filepath.Join(c.private, "server.db")); !os.IsNotExist(err) {
		t.Fatal("orphan first-run DB")
	}
	in, _ := c.Profile(service)
	in.Password = "Initial-secret-123"
	if err := c.Save(in); err != nil {
		t.Fatal(err)
	}
	oldPort := in.Port
	for _, committed := range []bool{false, true} {
		cfg := c.profiles[service].Clone()
		cfg.Server.Port = oldPort + 1
		cfg.Auth.Admin.Username = "replacement"
		change := store.HostChange{ID: "interrupted", AdminChanged: true}
		if _, err := config.BeginHostSave(c.private, change.ID); err != nil {
			t.Fatal(err)
		}
		if committed {
			if err := c.publishService(cfg, change); err != nil {
				t.Fatal(err)
			}
		} else if err := config.SaveHostConfig(c.bootstrap(), cfg, true); err != nil {
			t.Fatal(err)
		}
		_ = c.Close() // simulate the process exiting before journal cleanup
		c = newHost(t, root)
		s := c.State()
		if s.Error != "" || (s.Settings.Port == oldPort+1) != committed || (s.Settings.Username == "replacement") != committed {
			t.Fatalf("commit=%v, recovered %+v", committed, s)
		}
		if j, err := config.PendingHostSave(c.private); err != nil || j != nil {
			t.Fatal("stale journal")
		}
	}
}

func TestHostInterruptedBackup(t *testing.T) {
	root := t.TempDir()
	backup := filepath.Join(root, "private", ".host-rollback")
	if err := os.MkdirAll(backup, 0700); err != nil {
		t.Fatal(err)
	}
	tmp, err := os.CreateTemp(backup, ".config-*.yaml.tmp")
	if err != nil {
		t.Fatal(err)
	}
	if err := tmp.Close(); err != nil {
		t.Fatal(err)
	}
	c := newHost(t, root)
	if c.State().Error != "" {
		t.Fatal(c.State().Error)
	}
	if _, err := os.Lstat(backup); !os.IsNotExist(err) {
		t.Fatal("interrupted temporary file blocked cleanup")
	}
	in, _ := c.Profile(service)
	in.Password = "Initial-secret-123"
	if err := c.Save(in); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(backup, 0700); err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(backup, "other.yaml.tmp")
	if err := os.WriteFile(other, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := config.DiscardHostBackups(c.private); err == nil {
		t.Fatal("unrecognized entry silently removed")
	}
	if data, err := os.ReadFile(other); err != nil || string(data) != "keep" {
		t.Fatal("unrelated file removed")
	}
}

func TestHostGuestOwnership(t *testing.T) {
	c := newHost(t, t.TempDir())
	st := hostDB(t, c)
	ordinary, err := st.CreateAccount("guest", "ordinary", "old", "active")
	if err != nil {
		t.Fatal(err)
	}
	if managed, err := st.IsHostGuest(ordinary.ID); err != nil || managed {
		t.Fatal("unmarked account considered managed")
	}
	publish := func() error { return nil }
	change := store.HostChange{ID: "change", GuestHash: "new"}
	if _, err := st.ApplyHostChange(change, publish); err == nil {
		t.Fatal("took over ordinary account")
	}
	if _, err := st.ApplyHostChange(store.HostChange{ID: "disable", DisableGuest: true}, publish); err == nil {
		t.Fatal("disabled ordinary account")
	}
	if got, err := st.Account(ordinary.ID); err != nil || got.PasswordHash != "old" || got.Status != "active" {
		t.Fatal("ordinary account changed")
	}
	for i := 0; i < 2; i++ {
		previous, err := st.AccountByUsername("guest")
		if err != nil {
			t.Fatal(err)
		}
		deleted := "deleted"
		if _, err := st.UpdateAccount(previous.ID, nil, &deleted, "", nil); err != nil {
			t.Fatal(err)
		}
		if enabled, err := st.ApplyHostChange(change, publish); err != nil || !enabled {
			t.Fatalf("guest creation: %v", err)
		}
		current, err := st.AccountByUsername("guest")
		if err != nil || current.ID == previous.ID || current.Status != "active" {
			t.Fatal("reused deleted identity")
		}
		if old, err := st.Account(previous.ID); err != nil || old.Status != "deleted" || old.PasswordHash != "" {
			t.Fatal("deleted history lost")
		}
		if managed, err := st.IsHostGuest(current.ID); err != nil || !managed {
			t.Fatal("missing ownership")
		}
		if managed, err := st.IsHostGuest(previous.ID); err != nil || managed {
			t.Fatal("stale ownership")
		}
	}
}
