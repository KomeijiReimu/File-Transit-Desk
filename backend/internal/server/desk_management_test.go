package server

import (
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/security"
	"filetrans-backend/internal/store"
)

func TestDeskManagementPausedTokens(t *testing.T) {
	st, err := store.Open(":memory:", 100)
	if err != nil {
		t.Fatal(err)
	}
	defer st.DB.Close()
	cfg := testConfig(t.TempDir())
	paused := config.Dir{ID: "paused", Path: t.TempDir(), Type: config.ResourceDirectory, AllowUpload: true}
	rt, err := NewRuntimeWithOptions(cfg, st, "", Options{DevFrontendPort: 5173, HostPaused: []config.Dir{paused}})
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Shutdown()
	until := time.Now().Add(time.Hour)
	if err := st.CreateSession("admin-sid", until, "admin", "admin"); err != nil {
		t.Fatal(err)
	}
	create := func(d config.Dir, name string) int64 {
		t.Helper()
		token := &store.Token{Hash: security.HashToken(name), Type: "upload", DirID: d.ID, Path: name,
			ResourceFingerprint: resourceAuthorizationFingerprint(d), ExpiresAt: sqlNullTime(until)}
		if err := st.CreateToken(token); err != nil {
			t.Fatal(err)
		}
		return token.ID
	}
	check := func(ids ...int64) {
		t.Helper()
		links, err := rt.DeskLinks()
		if err != nil || links == nil || len(links) != len(ids) {
			t.Fatalf("desk: links=%+v err=%v", links, err)
		}
		req := httptest.NewRequest(http.MethodGet, "/api/tokens", nil)
		req.AddCookie(&http.Cookie{Name: "sid", Value: "admin-sid"})
		resp, err := rt.App.Test(req, -1)
		if err != nil {
			t.Fatal(err)
		}
		var tokens []tokenDTO
		decodeJSON(t, resp, &tokens)
		if resp.StatusCode != 200 || tokens == nil || len(tokens) != len(ids) {
			t.Fatalf("web: status=%d tokens=%+v", resp.StatusCode, tokens)
		}
		for i, id := range ids {
			if links[i].ID != id || tokens[i].ID != id || links[i].Valid != tokens[i].Valid || links[i].Path != tokens[i].Path {
				t.Fatalf("unexpected token at %d: desk=%+v web=%+v", i, links[i], tokens[i])
			}
		}
	}
	create(paused, "hidden")
	revoked := create(paused, "hidden-revoked")
	if err := st.Revoke(strconv.FormatInt(revoked, 10)); err != nil {
		t.Fatal(err)
	}
	if err := st.Audit("token_create", deskIP, "history: paused"); err != nil {
		t.Fatal(err)
	}
	check() // A wholly paused list must be [] on both interfaces.
	active, ok := cfg.Dir("default")
	if !ok {
		t.Fatal("missing test resource")
	}
	visible := create(active, "first/visible")
	other := create(active, "second/visible")
	create(paused, "hidden-again")
	removed := active
	removed.ID = "removed-but-not-paused"
	missing := create(removed, "unavailable")
	check(missing, other, visible)
	links, err := rt.DeskLinks()
	if err != nil || len(links) != 3 || links[1].Path != "second/visible" || links[2].Path != "first/visible" {
		t.Fatalf("missing relative link targets: %+v %v", links, err)
	}
	if all, err := st.Tokens(); err != nil || len(all) != 6 {
		t.Fatalf("listing changed stored tokens: %d %v", len(all), err)
	}
	activity, err := rt.DeskActivity()
	if err != nil || len(activity.Events) == 0 || activity.Events[0].Detail != "history: paused" {
		t.Fatalf("paused resource history not retained: %+v %v", activity.Events, err)
	}
}
