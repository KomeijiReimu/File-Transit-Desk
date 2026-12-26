package mobile

import (
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"filetrans-backend/internal/config"
)

const fixture = "ba0df455-1abb-4aea-adcc-d4a537c09990/sample.txt"

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func openFixture(t *testing.T, root string) *Client {
	t.Helper()
	c, err := openDesk(root)
	must(t, err)
	t.Cleanup(func() { must(t, c.Close()) })
	return c
}

func copyFixture(t *testing.T, root string) string {
	t.Helper()
	path := filepath.Join(root, "outbox", fixture)
	must(t, os.MkdirAll(filepath.Dir(path), 0700))
	must(t, os.WriteFile(path, []byte("private copy"), 0600))
	return path
}

func TestPrivateDeskMigration(t *testing.T) {
	root := t.TempDir()
	path := copyFixture(t, root)
	must(t, os.Mkdir(filepath.Join(root, "private"), 0700))
	must(t, os.Mkdir(filepath.Join(root, "inbox"), 0700))
	legacy := filepath.Join(root, "inbox", "received.txt")
	must(t, os.WriteFile(legacy, []byte("old"), 0600))
	must(t, config.SaveHostProfile(filepath.Join(root, "private", "host.yaml"), "quick", "127.0.0.1", 17878,
		[]config.Dir{{ID: "old", Path: path, Type: "file", AllowDownload: true}}))
	c := openFixture(t, root)
	s := c.controller.State()
	if s.Running || s.Inbox != filepath.Join(root, "desk-inbox") || !s.Settings.AutoHost || s.Settings.Access != "open" || len(s.Settings.Resources) != 1 {
		t.Fatal("legacy settings were published")
	}
	must(t, c.validate(s.Settings))
	if c.Start() == nil {
		t.Fatal("started before Android selected an interface")
	}
	must(t, c.Configure("127.0.0.1", 17878))
	if c.controller.State().Settings.AutoHost {
		t.Fatal("loopback treated as automatic")
	}
	must(t, c.ConfigureAuto(17879))
	if s := c.controller.State().Settings; !s.AutoHost || s.Port != 17879 || c.Start() == nil {
		t.Fatal("automatic selection must wait for an Android Wi-Fi address")
	}
	if c.CanDiscardCopy(fixture) {
		t.Fatal("legacy profile lost ownership of its private copy")
	}
	data, err := os.ReadFile(legacy)
	must(t, err)
	if string(data) != "old" {
		t.Fatal("legacy inbox changed")
	}
}

func TestCanDiscardCopyChecksPausedDiskReferences(t *testing.T) {
	root := t.TempDir()
	c := openFixture(t, root)
	must(t, c.Configure("127.0.0.1", 17878))
	path := filepath.Join(root, "private", "host.yaml")
	p, err := config.LoadHostProfile(path)
	must(t, err)
	paused := []config.Dir{{ID: "paused", Name: "sample.txt", Path: copyFixture(t, root), Type: "file", AllowDownload: true, Disabled: true}}
	// Simulate a successful publication followed by an error, so the live
	// controller still sees its old settings and only disk owns this copy.
	for _, group := range []*[]config.Dir{&p.Visitor.Paused, &p.ServicePaused} {
		*group = paused
		must(t, p.Save(path))
		_, err := config.LoadHostProfile(path)
		must(t, err)
		if c.CanDiscardCopy(fixture) {
			t.Fatal("paused copy may be deleted")
		}
		*group = nil
	}
	must(t, p.Save(path))
	if !c.CanDiscardCopy(fixture) {
		t.Fatal("unreferenced copy was retained")
	}
}

func TestMissingPausedCopy(t *testing.T) {
	root := t.TempDir()
	c := openFixture(t, root)
	path := copyFixture(t, root)
	must(t, c.Configure("127.0.0.1", 17878))
	must(t, c.Include(`["`+fixture+`"]`))
	id := c.controller.State().Settings.Resources[1].ID
	must(t, c.Toggle(id, false))
	must(t, os.Remove(path))
	must(t, c.SetPassword("1234"))
	must(t, c.SetLimits(64, 16))
	must(t, os.Remove(filepath.Dir(path)))
	must(t, c.Configure("127.0.0.1", 17879))
	if !errors.Is(c.Toggle(id, true), missingFile) {
		t.Fatal("missing copy resumed")
	}
	s := c.controller.State().Settings
	if !s.Resources[1].Disabled || s.Access != "password" || s.UploadMaxFileMB != 16 || s.AutoHost || s.Host != "127.0.0.1" || s.Port != 17879 {
		t.Fatal("failed resume changed saved settings")
	}
	s.Resources[1].Path = filepath.Join(root, "private", "secret")
	if !errors.Is(c.validate(s), unsafePath) {
		t.Fatal("accepted an out-of-root paused copy")
	}
	must(t, os.Symlink(filepath.Join(root, "private"), filepath.Dir(path)))
	if !errors.Is(c.SetLimits(32, 16), unsafePath) {
		t.Fatal("accepted a symlinked directory for a missing paused file")
	}
	must(t, c.Remove(id))
	if !errors.Is(c.Remove(id), missingFile) || !errors.Is(c.Rename(id, "sample.txt"), missingFile) {
		t.Fatal("missing import reported as a path violation")
	}
	if len(c.controller.State().Settings.Resources) != 1 {
		t.Fatal("could not remove unavailable import")
	}
}

func TestNetworkValidationFeedback(t *testing.T) {
	c := openFixture(t, t.TempDir())
	if err := c.Configure("0.0.0.0", 17878); err == nil || err.Error() != "请选择局域网地址或「仅本机」。" {
		t.Fatalf("unexpected address feedback: %v", err)
	}
	for _, err := range []error{c.Configure("127.0.0.1", 0), c.ConfigureAuto(65536)} {
		if err == nil || err.Error() != "请输入 1 到 65535 之间的端口号。" {
			t.Fatalf("unexpected port feedback: %v", err)
		}
	}
}

func TestPrivateDeskPaths(t *testing.T) {
	root := t.TempDir()
	if _, err := Open(root); !errors.Is(err, unsafePath) {
		t.Fatal("accepted non-app root")
	}
	c := openFixture(t, root)
	for _, address := range []string{"0.0.0.0", "::", "::1", "192.0.2.1", "localhost", ""} {
		if c.Configure(address, 17878) == nil {
			t.Fatal("accepted a non-private address")
		}
	}
	for _, relative := range []string{"../private/host.yaml", "/etc/hosts", filepath.Dir(fixture) + "/../x", "bad/file"} {
		if _, err := c.copyPath(relative); !errors.Is(err, unsafePath) {
			t.Fatal("unsafe copy path accepted")
		}
	}
	path := copyFixture(t, root)
	must(t, os.Symlink(path, filepath.Join(filepath.Dir(path), "alias")))
	if _, err := c.copyPath(filepath.Dir(fixture) + "/alias"); !errors.Is(err, unsafePath) {
		t.Fatal("symlink accepted")
	}
	s := c.controller.State().Settings
	s.Resources[0].Path = filepath.Join(root, "inbox")
	if !errors.Is(c.validate(s), unsafePath) {
		t.Fatal("accepted legacy inbox")
	}
}

func localPort(t *testing.T) int32 {
	t.Helper()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	must(t, err)
	port := listener.Addr().(*net.TCPAddr).Port
	must(t, listener.Close())
	return int32(port)
}

func TestVisitorMessagesBoundToInstance(t *testing.T) {
	root := t.TempDir()
	c := openFixture(t, root)
	if c.controller.State().Settings.VisitorChat {
		t.Fatal("chat must start disabled")
	}
	must(t, c.Configure("127.0.0.1", localPort(t)))
	must(t, c.SetVisitorChat(true))
	must(t, c.Close())
	c = openFixture(t, root)
	must(t, c.Start())
	id := c.controller.State().ManagementID
	must(t, c.SendMessage(id, "hello"))
	data, err := c.Messages(id)
	must(t, err)
	var messages []message
	must(t, json.Unmarshal([]byte(data), &messages))
	if len(messages) != 1 || messages[0].Body != "hello" || messages[0].Author != "我" || !messages[0].Mine || strings.Contains(data, "127.0.0.1") {
		t.Fatal("wrong local message projection")
	}
	must(t, c.SetLimits(24, 12))
	if c.SendMessage(id, "stale") == nil {
		t.Fatal("stale send reached another listener")
	}
	if _, err := c.Messages(id); err == nil {
		t.Fatal("stale read reached another listener")
	}
	data, err = c.Messages(c.controller.State().ManagementID)
	must(t, err)
	if data != "[]" {
		t.Fatal("messages crossed listener generations")
	}
	must(t, c.SetVisitorChat(false))
	if c.SendMessage(c.controller.State().ManagementID, "disabled") == nil {
		t.Fatal("disabled chat accepted a send")
	}
}

func TestPrivateDeskLiveChanges(t *testing.T) {
	root := t.TempDir()
	c := openFixture(t, root)
	path := copyFixture(t, root)
	if !c.CanDiscardCopy(fixture) {
		t.Fatal("unregistered copy cannot be cleaned up")
	}
	must(t, c.Configure("127.0.0.1", localPort(t)))
	must(t, c.Start())
	must(t, c.SetPassword("1234"))
	must(t, c.SetLimits(32, 16))
	batch, err := json.Marshal([]string{fixture})
	must(t, err)
	must(t, c.Include(string(batch)))
	s := c.controller.State()
	if !s.Running || s.Settings.AutoHost || s.Settings.Access != "password" || s.Settings.UploadMaxMB != 32 || s.Settings.UploadMaxFileMB != 16 || len(s.Settings.Resources) != 2 || c.CanDiscardCopy(fixture) {
		t.Fatal("running changes did not preserve the access policy and copy ownership")
	}
	snapshot, err := c.Snapshot()
	must(t, err)
	if strings.Contains(snapshot, "accessPassword") || strings.Contains(snapshot, "passwordHash") {
		t.Fatal("secret field in snapshot")
	}
	id := s.Settings.Resources[1].ID
	var observed struct {
		Sizes    map[string]int64 `json:"sizes"`
		Activity *struct {
			Sessions []any `json:"sessions"`
			Events   []any `json:"events"`
		} `json:"activity"`
	}
	must(t, json.Unmarshal([]byte(snapshot), &observed))
	if observed.Sizes[id] != int64(len("private copy")) || observed.Activity == nil || len(observed.Activity.Sessions) != 0 {
		t.Fatal("wrong file size or activity")
	}
	if c.ConfigureAuto(17878) == nil || c.Toggle("inbox", false) == nil || c.Rename(id, "../sample.txt") == nil {
		t.Fatal("unsafe live edit accepted")
	}
	must(t, c.Rename(id, "display.txt"))
	must(t, c.Toggle(id, false))
	if _, err := c.Link(id); err == nil || c.CanDiscardCopy(fixture) {
		t.Fatal("paused file was linkable or lost its copy")
	}
	paused := c.controller.State().Settings.Resources[1]
	if paused.ID != id || !paused.Disabled || paused.Name != "display.txt" || paused.Path != path {
		t.Fatal("pause changed the file identity")
	}
	must(t, c.Toggle(id, true))
	for _, target := range []string{"inbox", id} {
		link, err := c.Link(target)
		must(t, err)
		if !strings.HasPrefix(link, "/share/") {
			t.Fatal("temporary link missing")
		}
	}
	if c.SetLimits(1, 2) == nil || c.Remove("inbox") == nil {
		t.Fatal("invalid changes accepted")
	}
	must(t, c.Remove(id))
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("removed file left a private copy")
	}
	must(t, c.StopNow())
	must(t, c.Close())
	reopened := openFixture(t, root)
	if reopened.controller.State().Settings.Access != "password" {
		t.Fatal("forgot access policy")
	}
	must(t, reopened.SetPassword(""))
	if reopened.controller.State().Settings.Access != "open" {
		t.Fatal("password not cleared")
	}
}
