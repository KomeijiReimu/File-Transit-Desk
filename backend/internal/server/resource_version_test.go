package server

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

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
