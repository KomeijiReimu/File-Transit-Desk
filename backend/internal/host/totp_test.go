package host

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"filetrans-backend/internal/config"
	"github.com/pquerna/otp/totp"
)

func deskTOTPCode(t *testing.T, secret string) string {
	t.Helper()
	code, err := totp.GenerateCode(secret, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	return code
}

func TestDeskTOTPBindingAndRotation(t *testing.T) {
	const first = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP"
	const second = "MFRGGZDFMZTWQ2LKMFRGGZDFMZTWQ2LK"
	root := t.TempDir()
	c := testDesk(t, root)
	quickDraft := localDeskSettings(t, c)
	quickDraft.TOTPEnabled, quickDraft.TOTPSecret, quickDraft.TOTPCode = true, first, deskTOTPCode(t, first)
	if err := c.Save(quickDraft); err == nil {
		t.Fatal("paired outside account mode")
	}
	in := localAdminSettings(t, c)
	in.TOTPEnabled = true
	if err := c.Save(in); err == nil {
		t.Fatal("enabled without a key")
	}
	in.TOTPSecret, in.TOTPCode = strings.ToLower(first), deskTOTPCode(t, first)
	if err := c.Save(in); err != nil {
		t.Fatal(err)
	}
	alice := deskMember(t, c, "alice")
	in = c.State().Settings
	in.Resources[0].AccountAccess = selectMembers(alice.AccessKey)
	if err := c.Save(in); err != nil {
		t.Fatal(err)
	}
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	c = testDesk(t, root)
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	state := c.State()
	if !state.Settings.TOTPEnabled || !state.Settings.TOTPConfigured || state.Settings.TOTPSecret != "" || state.Settings.TOTPCode != "" {
		t.Fatal("wrong pairing state after restart")
	}
	login := func(secret string) func(string, string, string, int) string {
		t.Helper()
		client := deskHTTP(t, c)
		body := client("POST", "/api/auth/login", `{"code":"`+deskTOTPCode(t, secret)+`"}`, 200)
		if !strings.Contains(body, `"authMethod":"totp"`) || strings.Contains(body, secret) {
			t.Fatal("unexpected dynamic login response")
		}
		return client
	}
	user := deskHTTP(t, c)
	user("POST", "/api/auth/account-login", `{"username":"alice","password":"personal-pass"}`, 200)
	shared := login(first)
	if !strings.Contains(user("GET", "/api/dirs", "", 200), `"inbox"`) || shared("GET", "/api/dirs", "", 200) != "[]" {
		t.Fatal("shared login received personal permissions")
	}
	shared("GET", "/api/files/list?dirId=inbox", "", 404)
	for _, pair := range [][2]string{{"bad-secret!", "000000"}, {"", "123456"}, {second, ""}, {second, "no-code"}, {second, "1234567"}, {second, "000000"}} {
		if pair[0] == second && totp.Validate(pair[1], second, time.Now()) {
			// Even 000000 is occasionally a legitimate time-based code.
			continue
		}
		bad := state.Settings
		bad.TOTPSecret, bad.TOTPCode = pair[0], pair[1]
		err := c.Apply(bad)
		if err == nil || c.State().ManagementID != state.ManagementID {
			t.Fatal("invalid pairing accepted or service interrupted")
		}
		data, marshalErr := json.Marshal(c.State())
		if marshalErr != nil || strings.Contains(string(data), first) || pair[0] != "" && strings.Contains(string(data), pair[0]) || pair[1] != "" && strings.Contains(err.Error(), pair[1]) {
			t.Fatal("pairing credentials leaked in state or validation error")
		}
	}
	in = state.Settings
	in.TOTPSecret, in.TOTPCode = second, deskTOTPCode(t, second)
	if err := c.Apply(in); err != nil {
		t.Fatal(err)
	}
	shared("GET", "/api/auth/me", "", 401)
	user("GET", "/api/auth/me", "", 200)
	shared = login(second)
	in = c.State().Settings
	in.TOTPEnabled = false
	if err := c.Apply(in); err != nil {
		t.Fatal(err)
	}
	request(t, c, "POST", "/api/auth/login", `{"code":"`+deskTOTPCode(t, second)+`"}`, 403)
	in = c.State().Settings
	if in.TOTPEnabled || !in.TOTPConfigured {
		t.Fatal("disabling lost the pairing")
	}
	in.TOTPEnabled = true
	if err := c.Apply(in); err != nil {
		t.Fatal(err)
	}
	shared("GET", "/api/auth/me", "", 401)
	user("GET", "/api/auth/me", "", 200)
	login(second)
	cfg, err := config.Load(c.bootstrap())
	if err != nil || cfg.Auth.TOTPSecret != second || !cfg.Accounts.TOTPEnabled {
		t.Fatal("wrong saved pairing")
	}
}
