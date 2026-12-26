package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"filetrans-backend/internal/config"

	"github.com/gofiber/fiber/v2"
)

func TestResourceAccessManagementAndVisibility(t *testing.T) {
	rt, dir := accountFilesRuntime(t)
	admin := &http.Cookie{Name: "sid", Value: "admin"}
	read := func() dirDTO {
		t.Helper()
		_, body := visitorRequest(t, rt, "GET", "/api/config", "", admin, 200)
		var cfg safeConfigDTO
		if err := json.Unmarshal([]byte(body), &cfg); err != nil || len(cfg.Resources) != 1 || cfg.Resources[0].ResourceVersion == "" {
			t.Fatal(body)
		}
		return cfg.Resources[0]
	}
	visible := func(sid string, count int) {
		t.Helper()
		_, body := visitorRequest(t, rt, "GET", "/api/dirs", "", &http.Cookie{Name: "sid", Value: sid}, 200)
		var dirs []dirDTO
		if json.Unmarshal([]byte(body), &dirs) != nil || len(dirs) != count || strings.Contains(body, "accountAccess") || strings.Contains(body, `"root"`) {
			t.Fatalf("%s: %s", sid, body)
		}
	}
	const path = "/api/config/resources/default"
	edit := func(name, version, extra string, want int) {
		t.Helper()
		body := fmt.Sprintf(`{"name":%q,"path":%q,"allowUpload":true,"allowDownload":true,"resourceVersion":%q%s}`, name, dir.Path, version, extra)
		visitorRequest(t, rt, "PUT", path, body, admin, want)
	}
	original := read()
	if !config.SameAccountAccess(original.AccountAccess, dir.AccountAccess) {
		t.Fatal("administrator cannot see current selection")
	}
	visible("member", 1)
	visible("other", 0)
	visible("user", 0)
	// Older forms omit the field. A new form left open in another tab must
	// not overwrite the rename or remove a different saved selection.
	edit("新名称", "", "", 200)
	renamed := read()
	if renamed.Name != "新名称" || !config.SameAccountAccess(renamed.AccountAccess, dir.AccountAccess) || renamed.ResourceVersion == original.ResourceVersion {
		t.Fatal("legacy edit changed the policy or retained a stale version")
	}
	const all = `,"accountAccess":{"mode":"all"}`
	edit("新名称", "", all, 409)
	edit("旧名称", original.ResourceVersion, all, 409)
	visitorRequest(t, rt, "DELETE", path+"?resourceVersion="+original.ResourceVersion, "", admin, 409)
	edit("新名称", renamed.ResourceVersion, `,"accountAccess":{}`, 400)
	edit("新名称", renamed.ResourceVersion, `,"accountAccess":{"mode":"selected","members":["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]}`, 409)
	visible("other", 0)
	edit("新名称", renamed.ResourceVersion, all, 200)
	open := read()
	if open.AccountAccess != nil || open.ResourceVersion == renamed.ResourceVersion {
		t.Fatal("explicit change to all did not take effect")
	}
	visible("other", 1)
	visible("user", 1)
	access, err := json.Marshal(dir.AccountAccess)
	if err != nil {
		t.Fatal(err)
	}
	edit("新名称", open.ResourceVersion, `,"accountAccess":`+string(access), 200)
	visible("other", 0)
	visible("member", 1)
}

func TestResourceUpdateOwnsRouteID(t *testing.T) {
	rt, dir := accountFilesRuntime(t)
	other, err := rt.store.AccountByUsername("other")
	if err != nil {
		t.Fatal(err)
	}
	access := &config.AccountAccess{Mode: "selected", Members: []string{other.AccessKey}}
	payload, err := json.Marshal(resourceRequest{Path: dir.Path, AllowDownload: true,
		ResourceVersion: editableResource(dir).ResourceVersion, AccountAccess: access})
	if err != nil {
		t.Fatal(err)
	}
	// Deterministically reuse the path buffer just after the update, without
	// depending on which pooled context receives the next request.
	const prefix = "/api/config/resources/"
	app := fiber.New()
	app.Put(prefix+":id", func(c *fiber.Ctx) error {
		if err := rt.server.updateResource(c); err != nil {
			return err
		}
		c.Path(prefix + strings.Repeat("x", len(dir.ID)))
		return nil
	})
	visitorRequest(t, &Runtime{App: app}, "PUT", prefix+dir.ID, string(payload), nil, 200)
	saved, err := config.Load(rt.server.configPath)
	if err != nil {
		t.Fatal(err)
	}
	for source, cfg := range map[string]*config.Config{"memory": rt.server.cfg(), "disk": saved} {
		item, ok := cfg.Dir(dir.ID)
		if !ok || item.Name != dir.ID || !config.SameAccountAccess(item.AccountAccess, access) {
			t.Fatalf("%s lost the resource ID, default name or member selection after the update", source)
		}
	}
	list := "/api/files/list?dirId=" + dir.ID
	visitorRequest(t, rt, "GET", list, "", &http.Cookie{Name: "sid", Value: "member"}, 404)
	newMember := &http.Cookie{Name: "sid", Value: "other"}
	_, listing := visitorRequest(t, rt, "GET", list, "", newMember, 200)
	if !strings.Contains(listing, "private.txt") {
		t.Fatal("new member cannot see the file")
	}
	_, data := visitorRequest(t, rt, "POST", "/api/files/download-lease",
		fmt.Sprintf(`{"dirId":%q,"path":"private.txt"}`, dir.ID), newMember, 200)
	var lease downloadLeaseResponse
	if err := json.Unmarshal([]byte(data), &lease); err != nil {
		t.Fatal(err)
	}
	if _, body := visitorRequest(t, rt, "GET", lease.URL, "", nil, 200); body != "private" {
		t.Fatal("new member downloaded different content")
	}
}

func TestMemberReplacementRevokesOnlyThatLocationsLeases(t *testing.T) {
	rt, dir := accountFilesRuntime(t)
	other, err := rt.store.AccountByUsername("other")
	if err != nil {
		t.Fatal(err)
	}
	second := config.CloneDir(dir)
	second.ID, second.Name, second.Path = "second", "其他资料", t.TempDir()
	if err := os.WriteFile(filepath.Join(second.Path, "private.txt"), []byte("private"), 0600); err != nil {
		t.Fatal(err)
	}
	cfg := rt.server.cfg()
	cfg.SetResources([]config.Dir{dir, second})
	member := &http.Cookie{Name: "sid", Value: "member"}
	type issued struct {
		download downloadLeaseResponse
		upload   uploadLeaseResponse
	}
	rangeAt := func(start string) func(*http.Request) {
		return func(r *http.Request) { r.Header.Set("Range", "bytes="+start) }
	}
	issue := func(id string) issued {
		t.Helper()
		var pair issued
		_, dl := visitorRequest(t, rt, "POST", "/api/files/download-lease", fmt.Sprintf(`{"dirId":%q,"path":"private.txt"}`, id), member, 200)
		_, ul := visitorRequest(t, rt, "POST", "/api/files/upload-lease", fmt.Sprintf(`{"dirId":%q,"fileName":"note.txt","fileSize":1}`, id), member, 200)
		if json.Unmarshal([]byte(dl), &pair.download) != nil || json.Unmarshal([]byte(ul), &pair.upload) != nil || pair.upload.Lease == "" {
			t.Fatal("missing transfer authorization")
		}
		if _, part := visitorRequest(t, rt, "GET", pair.download.URL, "", nil, 206, rangeAt("0-2")); part != "pri" {
			t.Fatal("wrong first range")
		}
		return pair
	}
	revoked, kept := issue(dir.ID), issue(second.ID)
	payload, err := json.Marshal(resourceRequest{Name: dir.Name, Path: dir.Path, AllowDownload: true, AllowUpload: true,
		ResourceVersion: editableResource(dir).ResourceVersion, AccountAccess: &config.AccountAccess{Mode: "selected", Members: []string{other.AccessKey}}})
	if err != nil {
		t.Fatal(err)
	}
	visitorRequest(t, rt, "PUT", "/api/config/resources/"+dir.ID, string(payload), &http.Cookie{Name: "sid", Value: "admin"}, 200)
	visitorRequest(t, rt, "GET", revoked.download.URL, "", nil, 401, rangeAt("3-"))
	if _, part := visitorRequest(t, rt, "GET", kept.download.URL, "", nil, 206, rangeAt("3-")); part != "vate" {
		t.Fatal("unaffected download did not resume")
	}
	post := func(u uploadLeaseResponse, status int) {
		t.Helper()
		visitorRequest(t, rt, "POST", u.RawUploadURL, "x", nil, status, func(r *http.Request) {
			r.Header.Set("Authorization", "Bearer "+u.Lease)
		})
	}
	post(revoked.upload, 401)
	post(kept.upload, 200)
	if _, err := os.Stat(filepath.Join(dir.Path, "note.txt")); !os.IsNotExist(err) {
		t.Fatal("removed member published a file")
	}
	if data, err := os.ReadFile(filepath.Join(second.Path, "note.txt")); err != nil || string(data) != "x" {
		t.Fatal("unaffected upload did not publish")
	}
}

func TestAdminAutomaticResourceIDsAndOverlappingSelection(t *testing.T) {
	rt, dir := accountFilesRuntime(t)
	admin := &http.Cookie{Name: "sid", Value: "admin"}
	const endpoint = "/api/config/resources"
	var previous string
	for _, sub := range []string{"甲", "乙"} {
		location := filepath.Join(dir.Path, sub, "照片")
		if err := os.MkdirAll(location, 0700); err != nil {
			t.Fatal(err)
		}
		payload := resourceRequest{Path: location, AllowDownload: true}
		post := func(status int) string {
			t.Helper()
			data, err := json.Marshal(payload)
			if err != nil {
				t.Fatal(err)
			}
			_, body := visitorRequest(t, rt, "POST", endpoint, string(data), admin, status)
			return body
		}
		post(409) // This child would otherwise open a second, unrestricted route.
		payload.AccountAccess = dir.AccountAccess
		var created dirDTO
		body := post(200)
		if json.Unmarshal([]byte(body), &created) != nil || created.ID == previous || !strings.HasPrefix(created.ID, "r-") || !validAPIResourceID(created.ID) || created.Name != "照片" || created.ResourceVersion == "" {
			t.Fatalf("unexpected automatic ID or name: %s", body)
		}
		previous = created.ID
		payload.ID = created.ID
		post(409)
	}
}

func TestPausedSelectionAndWebParentEdit(t *testing.T) {
	rt, parent := accountFilesRuntime(t)
	child := config.CloneDir(parent)
	child.ID, child.Name, child.Path = "child", "照片", filepath.Join(parent.Path, "photos")
	if err := os.Mkdir(child.Path, 0700); err != nil {
		t.Fatal(err)
	}
	if err := validateAccessOverlap([]config.Dir{parent, child}); err != nil {
		t.Fatal(err)
	}
	child.Disabled = true
	rt.server.hostPaused = []config.Dir{child}
	admin := &http.Cookie{Name: "sid", Value: "admin"}
	edit := func(access *config.AccountAccess, status int) string {
		t.Helper()
		body, err := json.Marshal(resourceRequest{Name: "新名称", Path: parent.Path, AllowDownload: true,
			AllowUpload: true, AccountAccess: access, ResourceVersion: editableResource(parent).ResourceVersion})
		if err != nil {
			t.Fatal(err)
		}
		_, result := visitorRequest(t, rt, "PUT", "/api/config/resources/default", string(body), admin, status)
		return result
	}
	if body := edit(&config.AccountAccess{Mode: "all"}, 409); !strings.Contains(body, "已暂停") {
		t.Fatal(body)
	}
	edit(nil, 200)
	current, _ := rt.server.cfg().Dir(parent.ID)
	child.Disabled = false
	if current.Name != "新名称" || !config.SameAccountAccess(current.AccountAccess, child.AccountAccess) {
		t.Fatal("parent edit changed the audience")
	}
	if err := validateAccessOverlap([]config.Dir{current, child}); err != nil {
		t.Fatalf("cannot restore after editing parent: %v", err)
	}
}

func TestVisitorDirectoryWatchTracksPublishedChangesOnly(t *testing.T) {
	cfg := testConfig(t.TempDir())
	cfg.Storage.Dirs[0].AllowDownload = false
	rt := visitorRuntime(t, cfg, "")
	cookie, binding := visitTestSession(t, rt, "")
	const endpoint = "/api/dirs?watch=1&since="
	watch := func(previous string, want int) string {
		t.Helper()
		response, body := visitorRequest(t, rt, "GET", endpoint+url.QueryEscape(previous), "", cookie, 200, func(req *http.Request) {
			req.Header.Set(sessionBindingHeader, binding)
		})
		var result struct {
			Revision string   `json:"revision"`
			Dirs     []dirDTO `json:"dirs"`
		}
		if response.Header.Get("Cache-Control") != "no-store" || json.Unmarshal([]byte(body), &result) != nil || result.Revision == "" || len(result.Dirs) != want || strings.Contains(body, `"root"`) {
			t.Fatal(body)
		}
		if (result.Revision == previous) != (result.Dirs == nil) {
			t.Fatalf("wrong change marker: %s", body)
		}
		return result.Revision
	}
	first := watch("", 1)
	watch(first, 0)
	next := rt.server.cfg().Clone()
	next.Storage.Dirs = append(next.Storage.Dirs, config.Dir{ID: "next", Name: "资料", Path: t.TempDir(), AllowDownload: true})
	rt.server.replaceConfig(next)
	watch(watch(first, 2), 0)
	visitorRequest(t, rt, "GET", endpoint+first, "", cookie, 409, func(req *http.Request) {
		req.Header.Set(sessionBindingHeader, "another-session")
	})
}
