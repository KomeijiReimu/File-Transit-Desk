package host

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"filetrans-backend/internal/security"
	"filetrans-backend/internal/server"
	"filetrans-backend/internal/store"
)

func managementHost(t *testing.T, mode string) *Controller {
	t.Helper()
	c, err := NewDesk(filepath.Join(t.TempDir(), "desk #1"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	p, err := c.Profile(mode)
	if err != nil {
		t.Fatal(err)
	}
	port, l := localPort(t)
	defer l.Close()
	p.AutoHost, p.Host, p.Port = false, "127.0.0.1", port
	if mode == service {
		p.Password, p.GuestPassword = "admin-test-password", "guest-test-password"
	}
	if err := c.Save(p); err != nil {
		t.Fatal(err)
	}
	return c
}

func TestDeskManagementAccounts(t *testing.T) {
	c := managementHost(t, service)
	offline := c.State().ManagementID
	page, err := c.DeskAccounts(offline, 1)
	if err != nil || page.HostGuestID <= 0 || page.Total != 1 {
		t.Fatalf("guest not listed: %d, %v", page.HostGuestID, err)
	}
	for _, name := range []string{"Guest", " ADMIN ", "bad user"} {
		if err := c.DeskAccount(offline, server.DeskAccountChange{Action: "create", Username: name, Password: "some-password"}); err == nil {
			t.Fatalf("accepted %q", name)
		}
	}
	for _, action := range []string{"disable", "enable", "delete", "reset"} {
		cmd := server.DeskAccountChange{Action: action, ID: page.HostGuestID}
		if action == "reset" {
			cmd.Password = "changed-password"
		}
		if err := c.DeskAccount(offline, cmd); err == nil {
			t.Fatalf("allowed %s on managed guest", action)
		}
	}
	if err := c.DeskAccount(offline, server.DeskAccountChange{Action: "create", Username: " Alice ", Password: "initial-password"}); err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	id := c.State().ManagementID
	st := c.run.store
	u, err := st.AccountByUsername("alice")
	if err != nil || u.Status != "active" || security.Validate(u.PasswordHash) != nil {
		t.Fatalf("account not normalized or hashed: %v", err)
	}
	pending, err := st.CreateAccount("pending", "Pending", u.PasswordHash, "pending")
	if err != nil {
		t.Fatal(err)
	}
	if err := c.DeskAccount(id, server.DeskAccountChange{Action: "enable", ID: pending.ID}); err != nil {
		t.Fatal(err)
	}
	if approved, err := st.Account(pending.ID); err != nil || approved.Status != "active" {
		t.Fatal("pending account not approved")
	}
	change := func(action, password string) {
		t.Helper()
		if err := c.DeskAccount(id, server.DeskAccountChange{Action: action, ID: u.ID, Password: password}); err != nil {
			t.Fatal(err)
		}
	}
	for _, stale := range []string{"", offline} {
		if err := c.DeskAccount(stale, server.DeskAccountChange{Action: "delete", ID: u.ID}); err == nil {
			t.Fatal("stale request accepted")
		}
	}
	until := time.Now().Add(time.Hour)
	if err := st.CreateAccountSession("session-secret", until, until, u); err != nil {
		t.Fatal(err)
	}
	change("reset", "replacement-password")
	u, err = st.Account(u.ID)
	if ok, verifyErr := security.Verify(u.PasswordHash, []byte("replacement-password")); err != nil || !ok || verifyErr != nil || st.SessionValid("session-secret") {
		t.Fatal("reset did not change the password and revoke the old session")
	}
	if err := st.CreateAccountSession("session-two", until, until, u); err != nil {
		t.Fatal(err)
	}
	change("disable", "")
	change("enable", "")
	if st.SessionValid("session-two") {
		t.Fatal("disabled session revived")
	}
	change("delete", "")
	if err := c.DeskAccount(id, server.DeskAccountChange{Action: "enable", ID: u.ID}); err == nil {
		t.Fatal("deleted account revived")
	}
	stop(t, c)
	current := c.State().ManagementID
	if current == offline || current == id || current == "" {
		t.Fatal("stopped generation reused")
	}
	path := filepath.Join(c.private, "server.db")
	if err := os.Rename(path, path+".away"); err != nil {
		t.Fatal(err)
	}
	if _, err := c.DeskAccounts(current, 1); err == nil {
		t.Fatal("opened missing account store")
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("created a replacement database")
	}
}

func TestDeskManagementChatAndActivity(t *testing.T) {
	c := managementHost(t, service)
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	id, st := c.State().ManagementID, c.run.store
	now := time.Now()
	for _, text := range []string{"visible", "withdrawn-private", "deleted-private"} {
		m, _, err := st.CreateChatMessage(store.ChatCreateInput{AuthorRole: "user", AuthorKey: "author-secret", AuthorTag: "other", Body: text, CreatedAt: now})
		if err != nil {
			t.Fatal(err)
		}
		switch text {
		case "withdrawn-private":
			_, _, err = st.WithdrawChatMessage(m.ID, m.AuthorKey, "user", "", now.Add(time.Second), time.Minute)
		case "deleted-private":
			_, _, err = st.DeleteChatMessage(m.ID, "admin", "", now.Add(time.Second))
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	if err := c.DeskSend(id, "invalid\x00text"); err == nil {
		t.Fatal("unsafe control character accepted")
	}
	if err := c.DeskSend(id, "  reply\r\ntext  "); err != nil {
		t.Fatal(err)
	}
	items, err := c.DeskMessages(id)
	if err != nil || len(items) != 2 || items[0].Mine || items[0].Body != "visible" || !items[1].Mine || items[1].Body != "reply\ntext" {
		t.Fatalf("unexpected messages: %d, %v", len(items), err)
	}
	if latest, err := st.LatestChatChangeSeq(); err != nil || latest != 6 {
		t.Fatalf("chat feed did not receive mutation: %d %v", latest, err)
	}
	until, idle := now.Add(time.Hour), now.Add(time.Minute)
	if err := st.CreateSessionWithIdle("admin-secret", until, idle, "admin", "operator"); err != nil {
		t.Fatal(err)
	}
	if err := st.CreateSessionWithIdle("expired-secret", until, now.Add(-time.Second), "admin", "expired"); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateVisitorSession("visitor-secret", now, until, idle, 10); err != nil {
		t.Fatal(err)
	}
	activity, err := c.DeskActivity(id)
	if err != nil || len(activity.Sessions) != 1 || activity.Sessions[0].Name != "operator" || !activity.Sessions[0].ExpiresAt.Equal(idle) || len(activity.Events) < 2 {
		t.Fatalf("unexpected activity: %v %v", activity, err)
	}
	data, err := json.Marshal([]any{activity, items})
	if err != nil || strings.Contains(string(data), "secret") || strings.Contains(string(data), "private") {
		t.Fatal("sensitive data in activity or messages")
	}
}

func TestDeskManagementVisitorChat(t *testing.T) {
	root := t.TempDir()
	c := testDesk(t, root)
	settings := localDeskSettings(t, c)
	if settings.VisitorChat {
		t.Fatal("new visitor profile enabled chat without consent")
	}
	settings.VisitorChat = true
	if err := c.Save(settings); err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	id := c.State().ManagementID
	if err := c.DeskSend(id, "one visit"); err != nil {
		t.Fatal(err)
	}
	if items, err := c.DeskMessages(id); err != nil || len(items) != 1 || !items[0].Mine || items[0].Body != "one visit" {
		t.Fatalf("message not visible to the host: %v", err)
	}
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	c = testDesk(t, root)
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	state := c.State()
	if !state.Settings.VisitorChat || c.DeskSend(id, "stale") == nil {
		t.Fatal("visitor preference or instance binding lost on restart")
	}
	if items, err := c.DeskMessages(state.ManagementID); err != nil || len(items) != 0 {
		t.Fatalf("visitor messages survived restart: count=%d, err=%v", len(items), err)
	}
	state.Settings.VisitorChat = false
	if err := c.Apply(state.Settings); err != nil {
		t.Fatal(err)
	}
	if current := c.State(); !current.Running || current.Settings.VisitorChat || c.DeskSend(current.ManagementID, "denied") == nil {
		t.Fatal("disabling chat did not take effect")
	}
}

func TestDeskManagementVisitorGeneration(t *testing.T) {
	c := managementHost(t, quick)
	start := func() string {
		t.Helper()
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		id := c.State().ManagementID
		if _, err := c.Link("inbox", "upload"); err != nil {
			t.Fatal(err)
		}
		return id
	}
	old := start()
	if _, err := c.DeskAccounts(old, 1); err == nil {
		t.Fatal("visitor domain could access accounts")
	}
	if _, err := c.DeskMessages(old); err == nil || c.DeskSend(old, "anonymous") == nil {
		t.Fatal("visitor domain could access chat")
	}
	stop(t, c)
	id := start()
	if id == old || c.DeskRevoke(old, 1) == nil {
		t.Fatal("old generation could revoke a new token")
	}
	links, err := c.DeskLinks(id)
	if err != nil || len(links) != 1 || links[0].ID != 1 || !links[0].Valid || links[0].DirID != "inbox" {
		t.Fatalf("unexpected links: %+v %v", links, err)
	}
	if err := c.DeskRevoke(id, 1); err != nil {
		t.Fatal(err)
	}
	if links, err = c.DeskLinks(id); err != nil || len(links) != 1 || links[0].Valid {
		t.Fatal("revoked link still valid")
	}
}
