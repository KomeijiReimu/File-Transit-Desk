package host

import (
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/server"
	"filetrans-backend/internal/store"
)

func deskMember(t *testing.T, c *Controller, name string) store.AccountUser {
	t.Helper()
	id := c.State().ManagementID
	if err := c.DeskAccount(id, server.DeskAccountChange{Action: "create", Username: name, Password: "personal-pass"}); err != nil {
		t.Fatal(err)
	}
	page, err := c.DeskAccounts(id, 1)
	if err != nil {
		t.Fatal(err)
	}
	for _, user := range page.Users {
		if user.Username == name && user.Status == "active" && len(user.AccessKey) == 32 {
			return user
		}
	}
	t.Fatalf("missing personal account %q", name)
	return store.AccountUser{}
}

func selectMembers(keys ...string) *config.AccountAccess {
	return &config.AccountAccess{Mode: "selected", Members: keys}
}

func checkInboxVisible(t *testing.T, c *Controller, name string, want bool) {
	t.Helper()
	check := deskRequests(t, c)
	check("/api/auth/account-login", fmt.Sprintf(`{"username":%q,"password":"personal-pass"}`, name), 200)
	var dirs []config.Dir
	if err := json.Unmarshal([]byte(check("/api/dirs", "", 200)), &dirs); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, dir := range dirs {
		if dir.ID == "inbox" {
			found = true
		}
	}
	if found != want {
		t.Fatalf("%s: expected inbox visible=%t; got %t", name, want, found)
	}
	if !want {
		check("/api/files/list?dirId=inbox", "", 404)
		check("/api/files/upload-lease", `{"dirId":"inbox","fileName":"not-allowed.txt","fileSize":1}`, 404)
	}
}

func TestDeskAccountAccessLifecycle(t *testing.T) {
	c := managementHost(t, service)
	root := filepath.Dir(c.private)
	alice := deskMember(t, c, "alice")
	bob := deskMember(t, c, "bob")
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	checkInboxVisible(t, c, "alice", true)
	checkInboxVisible(t, c, "bob", true)
	original := c.State()
	link, err := c.LinkSelected(original.Settings.Resources[0], "upload")
	if err != nil {
		t.Fatal(err)
	}
	info := "/t/" + strings.TrimPrefix(link, "/share/") + "/info"
	if !strings.Contains(request(t, c, "GET", info, "", 200), `"valid":true`) {
		t.Fatal("baseline link not active")
	}
	edit := c.State().Settings
	edit.Resources[0].AccountAccess = selectMembers(alice.AccessKey)
	edit.Revision = ""
	if !errors.Is(c.Apply(edit), errSettingsChanged) || c.State().ManagementID != original.ManagementID {
		t.Fatal("missing revision allowed a policy change or drained the service")
	}
	edit.Revision = original.Settings.Revision
	if err := c.Apply(edit); err != nil {
		t.Fatal(err)
	}
	if !errors.Is(c.Apply(original.Settings), errSettingsChanged) {
		t.Fatal("stale editor accepted after a policy change")
	}
	checkInboxVisible(t, c, "alice", true)
	checkInboxVisible(t, c, "bob", false)
	if _, err := c.LinkSelected(c.State().Settings.Resources[0], "upload"); err == nil {
		t.Fatal("issued a public link to a restricted resource")
	}
	if !strings.Contains(request(t, c, "GET", info, "", 200), `"valid":false`) {
		t.Fatal("old public link still valid")
	}
	// A JSON client sends a new pointer for the same policy. Pause must
	// compare by value, and resume must retain both permissions and members.
	edit = c.State().Settings
	edit.Resources[0].Disabled = true
	if err := c.Apply(edit); err != nil {
		t.Fatal(err)
	}
	checkInboxVisible(t, c, "alice", false)
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	c = testDesk(t, root)
	paused := c.State().Settings
	if len(paused.Resources) != 1 || !paused.Resources[0].Disabled || !config.SameAccountAccess(paused.Resources[0].AccountAccess, selectMembers(alice.AccessKey)) {
		t.Fatal("reopen lost the paused restriction")
	}
	paused.Resources[0].AccountAccess.Members[0] = bob.AccessKey
	if c.State().Settings.Revision != paused.Revision {
		t.Fatal("editing a paused draft changed the saved selection")
	}
	paused.Resources[0].Disabled = false
	if c.Save(paused) == nil {
		t.Fatal("resume also changed the audience")
	}
	edit = c.State().Settings
	edit.Resources[0].Disabled = false
	edit.Resources[0].AccountAccess = nil
	if err := c.Save(edit); err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	checkInboxVisible(t, c, "alice", true)
	checkInboxVisible(t, c, "bob", false)
	stop(t, c)
	edit = c.State().Settings
	edit.Resources[0].AccountAccess.Members[0] = bob.AccessKey
	if c.State().Settings.Revision != edit.Revision {
		t.Fatal("active draft mutated the stored selection")
	}
	if err := c.Save(edit); err != nil {
		t.Fatal(err)
	}
	edit.Resources[0].AccountAccess.Members[0] = alice.AccessKey
	if !config.SameAccountAccess(c.State().Settings.Resources[0].AccountAccess, selectMembers(bob.AccessKey)) {
		t.Fatal("save retained the caller's member slice")
	}
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	c = testDesk(t, root)
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	checkInboxVisible(t, c, "alice", false)
	checkInboxVisible(t, c, "bob", true)
	edit = c.State().Settings
	edit.Resources[0].AccountAccess = &config.AccountAccess{Mode: "all"}
	if err := c.Apply(edit); err != nil {
		t.Fatal(err)
	}
	if c.State().Settings.Resources[0].AccountAccess != nil {
		t.Fatal("explicit all did not normalize to unrestricted")
	}
	checkInboxVisible(t, c, "alice", true)
	checkInboxVisible(t, c, "bob", true)
	if !strings.Contains(request(t, c, "GET", info, "", 200), `"valid":false`) {
		t.Fatal("revoked link revived after removing restriction")
	}
}

func TestDeskCorrectPausedAudience(t *testing.T) {
	c := managementHost(t, service)
	root := filepath.Dir(c.private)
	alice := deskMember(t, c, "alice")
	bob := deskMember(t, c, "bob")
	edit := c.State().Settings
	edit.Resources[0].AccountAccess = selectMembers(alice.AccessKey)
	if err := c.Save(edit); err != nil {
		t.Fatal(err)
	}
	edit = c.State().Settings
	edit.Resources[0].Disabled = true
	edit.Resources[0].AccountAccess = selectMembers(bob.AccessKey)
	if c.Save(edit) == nil {
		t.Fatal("pause also changed the audience")
	}
	edit.Resources[0].AccountAccess = nil // older client keeps Alice
	if err := c.Save(edit); err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	before := c.State()
	for _, invalid := range []func(*Settings){
		func(s *Settings) { s.Revision = "" },
		func(s *Settings) { s.Resources[0].Name = "renamed" },
		func(s *Settings) { s.Resources[0].Type = config.ResourceFile },
		func(s *Settings) { s.Resources[0].Path = t.TempDir() },
		func(s *Settings) { s.Resources[0].AllowDownload = !s.Resources[0].AllowDownload },
		func(s *Settings) { s.Resources[0].AccountAccess = selectMembers(strings.Repeat("0", 32)) },
	} {
		edit = c.State().Settings
		edit.Resources[0].AccountAccess = selectMembers(bob.AccessKey)
		invalid(&edit)
		if c.Apply(edit) == nil || c.State().ManagementID != before.ManagementID || c.State().Settings.Revision != before.Settings.Revision {
			t.Fatal("invalid paused edit changed the service or its saved settings")
		}
	}
	edit = c.State().Settings
	edit.Resources[0].AccountAccess = selectMembers(bob.AccessKey)
	if err := c.Apply(edit); err != nil {
		t.Fatal(err)
	}
	if !errors.Is(c.Apply(before.Settings), errSettingsChanged) {
		t.Fatal("stale editor undid the correction")
	}
	checkInboxVisible(t, c, "alice", false)
	checkInboxVisible(t, c, "bob", false)
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	c = testDesk(t, root)
	edit = c.State().Settings
	want := before.Settings.Resources[0]
	want.AccountAccess = selectMembers(bob.AccessKey)
	if len(edit.Resources) != 1 || !config.SameDir(edit.Resources[0], want) || !want.Disabled {
		t.Fatal("reopen did not retain the correction and paused state")
	}
	edit.Resources[0].Disabled = false
	edit.Resources[0].AccountAccess = nil
	if err := c.Save(edit); err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	checkInboxVisible(t, c, "alice", false)
	checkInboxVisible(t, c, "bob", true)
}

func TestDeskAccountAccessPreservesExistingKeys(t *testing.T) {
	c := managementHost(t, service)
	alice := deskMember(t, c, "alice")
	bob := deskMember(t, c, "bob")
	edit := c.State().Settings
	edit.Resources[0].AccountAccess = selectMembers(alice.AccessKey)
	if err := c.Save(edit); err != nil {
		t.Fatal(err)
	}
	for _, user := range []store.AccountUser{alice, bob} {
		if err := c.DeskAccount(c.State().ManagementID, server.DeskAccountChange{Action: "disable", ID: user.ID}); err != nil {
			t.Fatal(err)
		}
	}
	page, err := c.DeskAccounts(c.State().ManagementID, 1)
	if err != nil {
		t.Fatal(err)
	}
	badSelections := []*config.AccountAccess{selectMembers(bob.AccessKey), selectMembers(strings.Repeat("0", 32)), selectMembers(), {Mode: "invalid"}}
	for _, user := range page.Users {
		if user.ID == page.HostGuestID && user.AccessKey != "" {
			badSelections = append(badSelections, selectMembers(user.AccessKey))
		}
	}
	for _, bad := range badSelections {
		edit = c.State().Settings
		edit.Resources[0].AccountAccess = bad
		if c.Save(edit) == nil {
			t.Fatal("invalid or inactive new selection accepted")
		}
	}
	edit = c.State().Settings
	edit.Resources[0].Name = "renamed while disabled"
	if err := c.Save(edit); err != nil {
		t.Fatal(err)
	}
	if err := c.DeskAccount(c.State().ManagementID, server.DeskAccountChange{Action: "delete", ID: alice.ID}); err != nil {
		t.Fatal(err)
	}
	edit = c.State().Settings
	edit.Resources[0].Name = "renamed after deletion"
	if err := c.Save(edit); err != nil {
		t.Fatal(err)
	}
	for _, body := range []string{`{}`, `{"accountAccess":null}`} {
		edit = c.State().Settings
		edit.Revision = ""
		edit.Resources[0].AccountAccess = nil
		if err := json.Unmarshal([]byte(body), &edit.Resources[0]); err != nil {
			t.Fatal(err)
		}
		if err := c.Save(edit); err != nil || !config.SameAccountAccess(c.State().Settings.Resources[0].AccountAccess, selectMembers(alice.AccessKey)) {
			t.Fatalf("old client widened access: %v", err)
		}
	}
	edit.Resources[0].AccountAccess = &config.AccountAccess{Mode: "all"}
	if !errors.Is(c.Save(edit), errSettingsChanged) {
		t.Fatal("unversioned removal accepted")
	}
	edit.Resources[0].AccountAccess, edit.Resources[0].ID = nil, "new-id"
	if !errors.Is(c.Save(edit), errSettingsChanged) {
		t.Fatal("unversioned replacement accepted")
	}
}

func TestDeskAccountAccessRejectsVisitorSelections(t *testing.T) {
	for _, access := range []string{"open", "password", "legacy"} {
		t.Run(access, func(t *testing.T) {
			var c *Controller
			if access == "legacy" {
				c = newHost(t, t.TempDir())
			} else {
				c = testDesk(t, t.TempDir())
			}
			edit := localDeskSettings(t, c)
			if access == "password" {
				edit.Access, edit.AccessPassword = access, "1234"
			}
			edit.Resources[0].AccountAccess = selectMembers(strings.Repeat("a", 32))
			if c.Save(edit) == nil {
				t.Fatal("visitor settings accepted a personal account selection")
			}
		})
	}
}
