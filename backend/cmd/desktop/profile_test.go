package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/host"
)

func TestControlSetupAndInbox(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	plan, err := storageAt(base, "", true)
	if err != nil {
		t.Fatal(err)
	}
	c := &control{plan: plan, address: "127.0.0.1:35709"}
	defer c.detach()
	u, err := c.launchURL()
	if err != nil {
		t.Fatal(err)
	}
	_, key, _ := strings.Cut(u, "#key=")
	session, ok := c.exchange(key)
	if !ok || c.windowExpired() {
		t.Fatal("expected a live control session")
	}
	call := func(endpoint, body string, status int) []byte {
		t.Helper()
		method := http.MethodGet
		if body != "" {
			method = http.MethodPost
		}
		r := httptest.NewRequest(method, "http://"+c.address+"/control/api/"+endpoint, strings.NewReader(body))
		r.Header.Set("Origin", "http://"+c.address)
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Authorization", "Bearer "+session)
		w := httptest.NewRecorder()
		c.ServeHTTP(w, r)
		if w.Code != status || !json.Valid(w.Body.Bytes()) {
			t.Fatalf("%s: %d %s", endpoint, w.Code, w.Body.String())
		}
		return w.Body.Bytes()
	}
	call("storage", "", 200)
	call("storage", "{", 400)
	call("start", "{}", 409)
	if _, err := os.Stat(plan.Portable); !os.IsNotExist(err) {
		t.Fatal("created data before choosing a location")
	}
	selectDir := func(path string, migrate bool, expected int) {
		b, err := json.Marshal(map[string]any{"path": path, "migrate": migrate})
		if err != nil {
			t.Fatal(err)
		}
		call("storage", string(b), expected)
	}
	selectDir(plan.Portable, false, 200)
	state := c.engine.State()
	if state.Running || state.AdminConfigured || state.Settings.Access != "open" || len(state.Settings.Resources) != 1 || state.Settings.Resources[0].AllowDownload {
		t.Fatal("unexpected first start defaults")
	}
	withoutRevision := state.Settings
	withoutRevision.Revision = ""
	withoutRevision.Resources = []config.Dir{}
	body, err := json.Marshal(withoutRevision)
	if err != nil {
		t.Fatal(err)
	}
	call("save", string(body), 409)
	if c.engine.State().Settings.Revision != state.Settings.Revision {
		t.Fatal("unversioned save changed the selected profile")
	}
	call("reveal", `{"id":"../../private"}`, 409)
	call("reveal", `{"path":"file:///"}`, 400)
	for _, name := range []string{"a.txt", ".upload-sample.tmp"} {
		if err := os.WriteFile(filepath.Join(state.Inbox, name), []byte(name), 0600); err != nil {
			t.Fatal(err)
		}
	}
	check := func() {
		var result struct {
			Items []inboxItem
			Path  string
		}
		if json.Unmarshal(call("inbox", "", 200), &result) != nil || result.Path != c.engine.State().Inbox || len(result.Items) != 1 || result.Items[0].Name != "a.txt" {
			t.Fatalf("inbox: %+v", result)
		}
	}
	check()
	selectDir(filepath.Join(base, "new"), false, 409)
	selectDir(plan.Portable, true, 409)
	check()
	if err := os.Remove(filepath.Join(state.Inbox, ".upload-sample.tmp")); err != nil {
		t.Fatal(err)
	}
	selectDir(filepath.Join(base, "new"), true, 200)
	if c.engine.State().Inbox == state.Inbox {
		t.Fatal("still using old directory")
	}
	check()
	if _, err := os.Stat(filepath.Join(state.Inbox, "a.txt")); err != nil {
		t.Fatal("original file lost")
	}
	c.sessionExpires = time.Now().Add(-time.Second)
	if !c.windowExpired() {
		t.Fatal("reopen must renew expired control session")
	}
	call("inbox", "", 401)
}

func TestRevealOnlySavedDirectories(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	state := host.State{Inbox: base, Settings: host.Settings{Resources: []config.Dir{{ID: "one", Type: config.ResourceFile, Path: filepath.Join(base, "app.exe")}}}}
	path, err := sharedFolder(state, "one")
	if err != nil || path != base {
		t.Fatalf("should reveal containing directory, got %s (%v)", path, err)
	}
	if _, err := sharedFolder(state, base); err == nil {
		t.Fatal("accepted raw directory instead of ID")
	}
}
