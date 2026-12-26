package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/host"
)

const testDropID = "0123456789abcdef0123456789abcdef"

func dropSession(t *testing.T, c *control) string {
	t.Helper()
	link, err := c.launchURL()
	_, key, _ := strings.Cut(link, "#key=")
	token, ok := c.exchange(key)
	if err != nil || !ok {
		t.Fatal("control session setup failed")
	}
	return "Bearer " + token
}

func TestControlFolderDropAPI(t *testing.T) {
	engine, err := host.NewDesk(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer engine.Close()
	c := &control{address: "127.0.0.1:32101", engine: engine}
	header := dropSession(t, c)
	request := func(action string, body []byte, auth string, status int) map[string]any {
		t.Helper()
		origin := "http://" + c.address
		r := httptest.NewRequest("POST", origin+"/control/api/"+action, bytes.NewReader(body))
		r.Header.Set("Origin", origin)
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Authorization", auth)
		w := httptest.NewRecorder()
		c.ServeHTTP(w, r)
		var reply map[string]any
		if w.Code != status || json.Unmarshal(w.Body.Bytes(), &reply) != nil {
			t.Fatalf("%s status %d, want %d with JSON", action, w.Code, status)
		}
		return reply
	}
	for _, bad := range []string{`null`, `""`, `0`, `"../path"`, `"` + strings.ToUpper(testDropID) + `"`,
		`"` + testDropID + `\u0000"`, `"` + testDropID + `","dropId":"` + testDropID + `"`} {
		request("pick", []byte(`{"type":"directory","dropId":`+bad+`}`), header, 400)
		request("save", []byte(`{"revision":"r","dropId":`+bad+`}`), header, 400)
	}
	pick := []byte(`{"type":"directory","dropId":"` + testDropID + `"}`)
	if request("pick", pick, header, 200)["path"] != "" {
		t.Fatal("non-native client received a selection")
	}
	path := t.TempDir()
	identity := folderIdentity{volume: 1, index: 2, created: 3}
	page := &dropDocument{entries: make(map[dropID]*folderDrop), inspect: func(p string) (folderIdentity, func(), bool) {
		return identity, func() {}, p == path
	}}
	c.dropPage = page
	c.offerDrop(page, testDropID, path)
	request("pick", pick, "", 401)
	request("pick", []byte(`{"type":"directory","dropId":"`+testDropID+`","path":"injected"}`), header, 400)
	if request("pick", []byte(`{"type":"file","dropId":"`+testDropID+`"}`), header, 200)["path"] != "" {
		t.Fatal("file picker accepted a folder drop")
	}
	in := engine.State().Settings
	in.AutoHost, in.Host = false, "127.0.0.1"
	in.Access, in.AccessPassword = "password", "private-test-password"
	resource := config.Dir{Type: config.ResourceDirectory, Path: path, AllowDownload: true}
	save := func(status int, extra ...config.Dir) map[string]any {
		t.Helper()
		settings := in
		settings.Resources = append(settings.Resources, extra...)
		body, err := json.Marshal(struct {
			host.Settings
			DropID string `json:"dropId"`
		}{settings, testDropID})
		if err != nil {
			t.Fatal(err)
		}
		return request("save", body, header, status)
	}
	save(409, resource) // not yet claimed
	if request("pick", pick, header, 200)["path"] != path || request("pick", pick, header, 200)["path"] != "" {
		t.Fatal("native selection was not returned exactly once")
	}
	save(409)
	save(409, resource, resource)
	save(409, config.Dir{Type: config.ResourceFile, Path: path, AllowDownload: true})
	save(409, config.Dir{Type: config.ResourceDirectory, Path: t.TempDir(), AllowDownload: true})
	identity.index++ // same text, different directory
	save(409, resource)
	identity.index--
	revision := in.Revision
	in.Revision = "stale"
	save(409, resource)
	if current := engine.State(); current.Running || current.Settings.Revision != revision {
		t.Fatal("pre-fill or failed confirmation changed sharing")
	}
	in.Revision = revision
	if result := save(200, resource); len(result) != 2 || result["added"] == nil || result["ok"] != true {
		t.Fatal("missing normal resource addition receipt")
	}
	in = engine.State().Settings
	save(409, resource)
	c.offerDrop(page, testDropID, path)
	if request("pick", pick, header, 200)["path"] != "" {
		t.Fatal("consumed drop was replayed")
	}
}

// Deliver the native half only once the request has registered its waiter.
type dropWaitContext struct {
	context.Context
	onWait func()
}

func (c *dropWaitContext) Done() <-chan struct{} {
	if c.onWait != nil {
		fn := c.onWait
		c.onWait = nil
		fn()
	}
	return c.Context.Done()
}

func TestControlFolderDropOrdering(t *testing.T) {
	c := &control{address: "127.0.0.1:32102"}
	r := httptest.NewRequest(http.MethodPost, "/", nil)
	r.Header.Set("Authorization", dropSession(t, c))
	page := &dropDocument{entries: make(map[dropID]*folderDrop), inspect: func(string) (folderIdentity, func(), bool) {
		return folderIdentity{index: 1}, func() {}, true
	}}
	c.dropPage = page
	ctx := &dropWaitContext{Context: r.Context(), onWait: func() { c.offerDrop(page, testDropID, "native") }}
	if got := c.pickDrop(r.WithContext(ctx), testDropID); got != "native" {
		t.Fatal("HTTP-before-STA selection lost")
	}
	settings := host.Settings{Resources: []config.Dir{{Type: config.ResourceDirectory, Path: "native"}}}
	c.mu.Lock()
	page.entries[testDropID].expires = time.Now().Add(-time.Second)
	c.mu.Unlock()
	if _, err := c.saveDrop(r, testDropID, settings); err != errDrop {
		t.Fatal("expired editor accepted")
	}
	const late = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	cancelled, cancel := context.WithCancel(r.Context())
	cancel()
	if c.pickDrop(r.WithContext(cancelled), late) != "" {
		t.Fatal("cancelled pick succeeded")
	}
	c.offerDrop(page, late, "late")
	if c.pickDrop(r, late) != "" {
		t.Fatal("late offer resurrected an abandoned pick")
	}
	const fresh = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	c.offerDrop(page, fresh, "native")
	if c.pickDrop(r, fresh) != "native" {
		t.Fatal("fresh selection failed")
	}
	// Rotate the session during the second filesystem check. The final
	// generation check must reject this before calling the host engine.
	var next string
	page.inspect = func(string) (folderIdentity, func(), bool) {
		next = dropSession(t, c)
		return folderIdentity{index: 1}, func() {}, true
	}
	if _, err := c.saveDrop(r, fresh, settings); err != errDrop || next == "" {
		t.Fatal("stale save passed a session change during inspection")
	}
	r.Header.Set("Authorization", next)
	if _, err := c.saveDrop(r, fresh, settings); err != errDrop {
		t.Fatal("new control session confirmed another session's selection")
	}
}

func TestControlFolderDropAcceptance(t *testing.T) {
	for _, outcome := range []string{"success", "retry", "retire", "cancel", "expire", "replace"} {
		t.Run(outcome, func(t *testing.T) {
			c := &control{address: "127.0.0.1:32103"}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			r := httptest.NewRequest(http.MethodPost, "/", nil).WithContext(ctx)
			r.Header.Set("Authorization", dropSession(t, c))
			entry := &folderDrop{phase: dropClaimed, path: "native", expires: time.Now().Add(dropLifetime)}
			page := &dropDocument{entries: map[dropID]*folderDrop{testDropID: entry}}
			c.dropPage = page
			released := false
			page.inspect = func(string) (folderIdentity, func(), bool) {
				if !c.mu.TryLock() {
					t.Fatal("locked during inspection")
				}
				c.mu.Unlock()
				return entry.identity, func() {
					if !c.mu.TryLock() {
						t.Fatal("locked during guard release")
					}
					c.mu.Unlock()
					released = true
				}, true
			}
			resources := []config.Dir{{Type: config.ResourceDirectory, Path: entry.path}}
			finish, err := c.acceptDrop(r, testDropID, resources)
			if err != nil || released || entry.phase != dropAccepted || !c.mu.TryLock() {
				t.Fatal("save not consumed before unlocked Apply")
			}
			c.mu.Unlock()
			if _, err := c.acceptDrop(r, testDropID, resources); err != errDrop {
				t.Fatal("accepted the same command twice")
			}
			// These events occur deterministically between acceptance and
			// completion, without scheduling a real slow host operation.
			switch outcome {
			case "retire":
				dropSession(t, c)
			case "cancel":
				cancel()
			case "expire":
				entry.expires = time.Now().Add(-time.Second)
			case "replace":
				c.dropPage = &dropDocument{entries: make(map[dropID]*folderDrop)}
			}
			finish(outcome != "success")
			if !released || (page.entries[testDropID] != nil) != (outcome == "retry") {
				t.Fatal("unexpected retry eligibility or leaked guard")
			}
			if outcome == "retry" && entry.phase != dropClaimed {
				t.Fatal("retry did not restore the original selection")
			}
		})
	}
}

func TestControlFolderDropRepeatedEdits(t *testing.T) {
	c := &control{address: "127.0.0.1:32104"}
	r := httptest.NewRequest(http.MethodPost, "/", nil)
	r.Header.Set("Authorization", dropSession(t, c))
	page := &dropDocument{entries: make(map[dropID]*folderDrop), inspect: func(string) (folderIdentity, func(), bool) {
		return folderIdentity{}, func() {}, true
	}}
	c.dropPage = page
	var latest dropID
	for i := 1; i <= 64; i++ {
		id := dropID(fmt.Sprintf("%032x", i))
		c.offerDrop(page, id, "native")
		if c.pickDrop(r, id) != "native" {
			t.Fatalf("editor %d could not pick a fresh folder", i)
		}
		latest = id
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(page.entries) != 64 || page.entries[latest] == nil {
		t.Fatal("lost selection or replay protection")
	}
	for id, entry := range page.entries {
		if id != latest && (entry != nil || c.dropLocked(page, id) != nil) {
			t.Fatal("old selection retained or replayable")
		}
	}
	for i := 0; i < maxDropPairs; i++ {
		if c.dropLocked(page, dropID(fmt.Sprintf("%032x", 100+i))) == nil {
			t.Fatal("old IDs occupied active pairing slots")
		}
	}
	if c.dropLocked(page, testDropID) != nil {
		t.Fatal("unbounded outstanding pair count")
	}
}
