package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"filetrans-backend/internal/config"
)

func TestHomeDownloadRejectsReplacedSingleFile(t *testing.T) {
	rt, dir := accountFilesRuntime(t)
	member := &http.Cookie{Name: "sid", Value: "member"}
	share := func(root string) string {
		t.Helper()
		dir.Type, dir.AllowUpload, dir.Path = config.ResourceFile, false, filepath.Join(root, "plan.txt")
		if err := os.WriteFile(dir.Path, []byte(root), 0600); err != nil {
			t.Fatal(err)
		}
		next := rt.server.cfg().Clone()
		next.SetResources([]config.Dir{dir})
		rt.server.replaceConfig(next)
		_, raw := visitorRequest(t, rt, "GET", "/api/dirs", "", member, 200)
		var entries []dirDTO
		if json.Unmarshal([]byte(raw), &entries) != nil || len(entries) != 1 || entries[0].ResourceVersion == "" || entries[0].Type != config.ResourceFile {
			t.Fatal("missing versioned single file")
		}
		return entries[0].ResourceVersion
	}
	old := share(t.TempDir())
	current := share(t.TempDir())
	const endpoint = "/api/files/download-lease"
	const body = `{"dirId":"default","path":"","resourceVersion":%q}`
	_, raw := visitorRequest(t, rt, "POST", endpoint, fmt.Sprintf(body, old), member, 409)
	var failure struct{ Code string }
	if json.Unmarshal([]byte(raw), &failure) != nil || failure.Code != "resource_version_changed" {
		t.Fatal("unexpected rejection", raw)
	}
	var count int
	if err := rt.store.DB.QueryRow("SELECT count(*) FROM download_leases").Scan(&count); err != nil || count != 0 {
		t.Fatal("stale selection issued a lease", err)
	}
	visitorRequest(t, rt, "POST", endpoint, fmt.Sprintf(body, current), member, 200)
	visitorRequest(t, rt, "POST", endpoint, `{"dirId":"default","path":""}`, member, 200)
}

func TestUploadQueueRejectsReplacedDirectory(t *testing.T) {
	s, app, st, _, replacement := newTransferGateTestServer(t)
	if err := st.CreateSession("operation-session", time.Now().Add(time.Hour), "user", ""); err != nil {
		t.Fatal(err)
	}
	getVersion := func() string {
		t.Helper()
		req := httptest.NewRequest("GET", "/api/dirs", nil)
		req.AddCookie(&http.Cookie{Name: "sid", Value: "operation-session"})
		resp, err := app.Test(req, 5000)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var dirs []dirDTO
		decodeJSON(t, resp, &dirs)
		if len(dirs) != 1 || dirs[0].Root != "" || dirs[0].ResourceVersion == "" || dirs[0].ResourceVersion == resourceAuthorizationFingerprint(s.cfg().Storage.Dirs[0]) {
			t.Fatal("expected an opaque selection version without exposing the root")
		}
		return dirs[0].ResourceVersion
	}
	const endpoint = "/api/files/upload-lease"
	const body = `{"dirId":"default","fileName":"new.txt","fileSize":0,"resourceVersion":%q}`
	version := getVersion()
	operationRequest(t, app, "POST", endpoint, "", fmt.Sprintf(body, version), 200, nil)
	s.configMu.Lock()
	s.config.Storage.Dirs[0].Path = replacement
	s.configMu.Unlock()
	var failure struct {
		Code string `json:"code"`
	}
	operationRequest(t, app, "POST", endpoint, "", fmt.Sprintf(body, version), 409, &failure)
	if failure.Code != "resource_version_changed" {
		t.Fatalf("unexpected error: %s", failure.Code)
	}
	operationRequest(t, app, "POST", endpoint, "", fmt.Sprintf(body, getVersion()), 200, nil)
}
