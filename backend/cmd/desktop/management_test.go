package main

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	"filetrans-backend/internal/host"
)

func TestDeskManagementControl(t *testing.T) {
	engine, err := host.NewDesk(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer engine.Close()
	p, err := engine.Profile("server")
	if err != nil {
		t.Fatal(err)
	}
	p.Password, p.AutoHost, p.Host = "test-admin-pass", false, "127.0.0.1"
	if err := engine.Save(p); err != nil {
		t.Fatal(err)
	}
	c := &control{engine: engine, address: "127.0.0.1:38100"}
	u, err := c.launchURL()
	if err != nil {
		t.Fatal(err)
	}
	_, key, _ := strings.Cut(u, "#key=")
	session, ok := c.exchange(key)
	if !ok {
		t.Fatal("no control session")
	}
	call := func(method, path, body string, want int) string {
		t.Helper()
		origin := "http://" + c.address
		r := httptest.NewRequest(method, origin+"/control/api/"+path, strings.NewReader(body))
		r.Header.Set("Origin", origin)
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Authorization", "Bearer "+session)
		w := httptest.NewRecorder()
		c.ServeHTTP(w, r)
		if w.Code != want || !json.Valid(w.Body.Bytes()) {
			t.Fatalf("%s: %d %s", path, w.Code, w.Body.String())
		}
		return w.Body.String()
	}
	var state host.State
	if err := json.Unmarshal([]byte(call("GET", "state", "", 200)), &state); err != nil || state.ManagementID == "" {
		t.Fatal("missing view binding")
	}
	query := "?managementId=" + state.ManagementID
	call("GET", "accounts", "", 409)
	call("GET", "accounts"+query+"&page=0", "", 400)
	call("GET", "accounts"+query+"&managementId=stale", "", 409)
	for _, path := range []string{"links", "messages", "activity"} {
		call("GET", path+query, "", 409)
	}
	create := `{"action":"create","username":"Alice","password":"secret-password"}`
	for path, body := range map[string]string{"account": create, "revoke": `{"id":1}`, "message": `{"body":"test"}`} {
		call("POST", path+query, body+" {}", 400)
		call("POST", path+query, `{"extra":true}`, 400)
	}
	if body := call("GET", "accounts"+query, "", 200); !strings.Contains(body, `"users":[]`) {
		t.Fatal("incomplete command changed accounts or empty list was null")
	}
	if body := call("POST", "account"+query, create, 200); !strings.Contains(body, `"ok":true`) {
		t.Fatal("missing acknowledgement")
	}
	if body := call("GET", "accounts"+query, "", 200); !strings.Contains(body, `"id":1`) || !strings.Contains(body, `"username":"alice"`) || strings.Contains(body, "secret") || strings.Contains(body, "argon2") {
		t.Fatal("unexpected account representation")
	}
	if body := call("GET", "accounts"+query+"&page=2", "", 200); !strings.Contains(body, `"users":[]`) || !strings.Contains(body, `"page":2`) || !strings.Contains(body, `"total":1`) {
		t.Fatal("pagination did not preserve total")
	}
}
