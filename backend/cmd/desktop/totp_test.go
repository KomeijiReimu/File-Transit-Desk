package main

import (
	"encoding/base32"
	"encoding/json"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"filetrans-backend/internal/host"
	"github.com/pquerna/otp/totp"
)

func TestControlTOTPSetup(t *testing.T) {
	engine, err := host.NewDesk(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer engine.Close()
	c := &control{address: "127.0.0.1:32101", engine: engine}
	origin, auth := "http://"+c.address, dropSession(t, c)
	call := func(method, action, body, source, authorization string, want int) string {
		t.Helper()
		r := httptest.NewRequest(method, origin+"/control/api/"+action, strings.NewReader(body))
		r.Header.Set("Origin", source)
		r.Header.Set("Authorization", authorization)
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		c.ServeHTTP(w, r)
		if w.Code != want || w.Header().Get("Cache-Control") != "no-store" || !json.Valid(w.Body.Bytes()) {
			t.Fatalf("%s: status %d, expected %d and non-cacheable JSON", action, w.Code, want)
		}
		return w.Body.String()
	}
	call("POST", "totp-setup", "{}", origin, "", 401)
	call("POST", "totp-setup", "{}", "http://example.org", auth, 403)
	call("GET", "totp-setup", "", origin, auth, 404)
	for _, invalid := range []string{"null", "{}{}", `{"secret":"existing"}`} {
		call("POST", "totp-setup", invalid, origin, auth, 400)
	}
	var setup struct{ Secret, URI string }
	if json.Unmarshal([]byte(call("POST", "totp-setup", "{}", origin, auth, 200)), &setup) != nil {
		t.Fatal("missing setup response")
	}
	u, err := url.Parse(setup.URI)
	if err != nil || u.Scheme != "otpauth" || u.Host != "totp" || u.Query().Get("secret") != setup.Secret {
		t.Fatal("incorrect pairing URI")
	}
	key, err := base32.StdEncoding.DecodeString(setup.Secret)
	if err != nil || len(key) != 20 {
		t.Fatal("wrong pairing key format")
	}
	profile, err := engine.Profile("server")
	if err != nil || profile.TOTPConfigured || profile.TOTPEnabled {
		t.Fatal("generating a candidate changed the profile")
	}
	profile.TOTPEnabled = true
	code, err := totp.GenerateCode(setup.Secret, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	draft, err := json.Marshal(struct {
		host.Settings
		Secret string `json:"totpSecret"`
		Code   string `json:"totpCode"`
	}{profile, setup.Secret, code})
	if err != nil {
		t.Fatal(err)
	}
	for _, reply := range []string{
		call("POST", "save", string(draft), origin, auth, 200),
		call("GET", "state", "", origin, auth, 200),
		call("GET", "profile?mode=server", "", origin, auth, 200),
		call("POST", "totp-setup", "{}", origin, auth, 200),
	} {
		if strings.Contains(reply, setup.Secret) || strings.Contains(reply, `"totpCode"`) || strings.Contains(reply, `"totpSecret"`) {
			t.Fatal("control response exposed saved credentials")
		}
	}
	if state := engine.State().Settings; !state.TOTPEnabled || !state.TOTPConfigured {
		t.Fatal("pairing was not saved")
	}
}
