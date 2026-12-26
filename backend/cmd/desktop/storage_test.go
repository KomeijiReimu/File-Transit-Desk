package main

import (
	"bytes"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/instance"
	"filetrans-backend/internal/security"
	"filetrans-backend/internal/store"
)

func storageFile(t *testing.T, path, data string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
}

func storageBytes(t *testing.T, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func storageSandbox(t *testing.T) (dir, base string) {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	dir, base = filepath.Join(root, "程序"), filepath.Join(root, "系统")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	return dir, base
}

func TestStorageChoiceGuidance(t *testing.T) {
	dir, _ := storageSandbox(t)
	storageFile(t, filepath.Join(dir, "keep.txt"), "unrelated")
	for _, p := range []storagePlan{{Existing: true}, {Root: dir + "-old"}, {Problem: "offline"}} {
		if _, err := p.selectRoot(dir, false); err == nil || strings.Contains(err.Error(), "空目录") || !strings.Contains(err.Error(), "请选择原数据目录") {
			t.Fatalf("recovery should require existing data: %v", err)
		}
	}
	if _, err := (storagePlan{}).selectRoot(dir, false); err == nil || !strings.Contains(err.Error(), "空目录") {
		t.Fatalf("first launch should offer an empty directory: %v", err)
	}
}

func TestStorageDiscovery(t *testing.T) {
	dir, base := storageSandbox(t)
	p, err := storageAt(dir, base, true)
	if err != nil || p.Root != "" || p.Existing || p.Portable != filepath.Join(dir, "data") || p.System != filepath.Join(base, "FileTransitDesk") {
		t.Fatalf("unexpected first launch: %+v, %v", p, err)
	}
	cli, err := storageAt(dir, base, false)
	defaultRoot := p.System
	if runtime.GOOS == "windows" {
		defaultRoot = p.Portable
	}
	if err != nil || cli.Root != defaultRoot || cli.remember(cli.Root) != nil {
		t.Fatal("headless default changed")
	}
	for _, path := range []string{p.marker, p.Portable, base} {
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("discovery created %s", path)
		}
	}
	if _, err := p.selectRoot("data", false); err == nil {
		t.Fatal("accepted relative choice")
	}
	root, err := p.selectRoot(p.Portable, false)
	if err != nil || root != p.Portable {
		t.Fatal(root, err)
	}
	explicit, err := discoverStorage(root, true)
	if err != nil || explicit.Root != root || explicit.remember(root) != nil {
		t.Fatal("explicit root not honored")
	}
	if _, err := os.Stat(filepath.Join(root, "private", storageOrigin)); !os.IsNotExist(err) {
		t.Fatal("-data wrote a marker")
	}
	stale := p
	if err := p.remember(root); err != nil {
		t.Fatal(err)
	}
	if err := stale.remember(root); err == nil {
		t.Fatal("stale picker overwrote a more recent selection")
	}
	if bytes.Contains(storageBytes(t, p.marker), []byte(dir)) {
		t.Fatal("portable marker contains an absolute root")
	}
	if err := os.Rename(root, root+"-offline"); err != nil {
		t.Fatal(err)
	}
	if bad, err := storageAt(dir, base, true); err != nil || bad.Root != "" || bad.Problem == "" {
		t.Fatal("missing portable disk was ignored")
	}
	if _, err := storageAt(dir, base, false); err == nil {
		t.Fatal("headless launch fell back to system directory")
	}
	if _, err := os.Stat(root); !os.IsNotExist(err) {
		t.Fatal("missing directory recreated")
	}
}

func TestStorageWindowsHeadless(t *testing.T) {
	dir, base := storageSandbox(t)
	discover := func() storagePlan {
		t.Helper()
		p, err := storageForPlatform(dir, base, false, "windows")
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	p := discover()
	if p.Root != p.Portable {
		t.Fatal("a fresh headless launch must use portable data")
	}
	if _, err := os.Stat(base); !os.IsNotExist(err) {
		t.Fatal("created AppData on discovery")
	}
	storageFile(t, filepath.Join(p.System, "private/host.yaml"), "legacy")
	if err := os.Mkdir(p.Portable, 0700); err != nil {
		t.Fatal(err)
	}
	if discover().Root != p.System {
		t.Fatal("empty portable directory hid the original profile")
	}
	storageFile(t, filepath.Join(p.Portable, "private/server.db.lock"), "")
	if err := os.Mkdir(filepath.Join(p.Portable, "desk-inbox"), 0700); err != nil {
		t.Fatal(err)
	}
	if discover().Root != p.System {
		t.Fatal("unconfigured portable directory hid the original profile")
	}
	storageFile(t, filepath.Join(p.Portable, "private/host.yaml"), "portable")
	if discover().Root != p.Portable {
		t.Fatal("existing portable profile not preferred")
	}
}

func TestStorageDarwinBundleAndAliases(t *testing.T) {
	dir, base := storageSandbox(t)
	bundle := filepath.Join(dir, "Transit.app")
	bin := filepath.Join(bundle, "Contents", "MacOS")
	if err := os.MkdirAll(bin, 0700); err != nil {
		t.Fatal(err)
	}
	p, err := storageForPlatform(bin, base, true, "darwin")
	if err != nil || p.Portable != filepath.Join(dir, "Transit Data", "data") || filepath.Dir(p.marker) != filepath.Dir(p.Portable) {
		t.Fatalf("bundle storage unexpectedly placed: %+v, %v", p, err)
	}
	root, err := p.selectRoot(p.Portable, false)
	if err != nil || p.remember(root) != nil {
		t.Fatal("could not save portable selection outside bundle")
	}
	if entries, err := os.ReadDir(bin); err != nil || len(entries) != 0 {
		t.Fatal("bundle modified")
	}
	for _, input := range []string{"/var/folders/test", "/tmp/example"} {
		if storageSystemAlias(input, "darwin") != "/private"+input || storageSystemAlias(input, "linux") != input {
			t.Fatal("unexpected system alias normalization")
		}
	}
	if storageSystemAlias("/variant", "darwin") != "/variant" {
		t.Fatal("accepted a prefix other than the system alias")
	}
	if err := os.Symlink(bin, filepath.Join(root, "private", "server.db")); err != nil {
		t.Skip("symlinks unavailable")
	}
	if _, err := discoverStorage(root, false); err == nil {
		t.Fatal("followed a private symlink")
	}
}

func TestStorageCopyAndPortableMove(t *testing.T) {
	dir, base := storageSandbox(t)
	old := filepath.Join(base, "FileTransitDesk")
	private := filepath.Join(old, "private")
	for _, name := range []string{"inbox/private.txt", "desk-inbox/visitor.txt", "server-inbox/server.txt", "outbox/copy-1/photo.png", "private/runtime/msedge.exe", "private/reopen"} {
		storageFile(t, filepath.Join(old, name), name)
	}
	ref := func(id, name string) config.Dir {
		return config.Dir{ID: id, Type: config.ResourceDirectory, Name: id, Path: filepath.Join(old, name), AllowUpload: true}
	}
	outside := filepath.Join(base, "external")
	hash, err := security.Hash([]byte("example-test-only"))
	if err != nil {
		t.Fatal(err)
	}
	prof := config.HostProfile{Mode: "server", Host: "127.0.0.1", Port: 17878,
		Resources: []config.Dir{ref("legacy", "inbox"), {ID: "copied", Path: filepath.Join(old, "outbox/copy-1/photo.png"), Type: config.ResourceFile, AllowDownload: true}},
		Visitor:   &config.HostVisitor{Version: 1, Access: "password", PasswordHash: hash, Host: "127.0.0.1", Port: 17878, AutoHost: true, UploadMaxMB: 100, UploadMaxFileMB: 100, Resources: []config.Dir{ref("visit", "desk-inbox")}}}
	if err := prof.Save(filepath.Join(private, "host.yaml")); err != nil {
		t.Fatal(err)
	}
	cfg := config.Default()
	cfg.Accounts.TOTPEnabled = false
	cfg.Auth.Admin.Username, cfg.Auth.Admin.PasswordHash = "admin", hash
	cfg.Database.Path = filepath.Join(private, "server.db")
	cfg.Storage.Dirs = []config.Dir{ref("service", "server-inbox"), {ID: "external", Name: "external", Path: outside, Type: config.ResourceDirectory, AllowDownload: true}}
	if err := config.SaveHostConfig(filepath.Join(private, "config.yaml"), cfg, true); err != nil {
		t.Fatal(err)
	}
	original := storageBytes(t, filepath.Join(private, "settings.yaml"))
	st, err := store.Open(cfg.Database.Path, 100)
	if err != nil {
		t.Fatal(err)
	}
	defer st.DB.Close()
	if _, err := st.DB.Exec("PRAGMA journal_mode=WAL; CREATE TABLE snapshot(value TEXT); INSERT INTO snapshot VALUES('committed')"); err != nil {
		t.Fatal(err)
	}
	p, err := storageAt(dir, base, true)
	if err != nil || !p.Existing || p.Root != "" {
		t.Fatal("legacy data not offered")
	}
	if _, err := p.selectRoot(p.Portable, false); err == nil {
		t.Fatal("silently initialized fresh data")
	}
	root, err := p.selectRoot(p.Portable, true)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(original, storageBytes(t, filepath.Join(private, "settings.yaml"))) {
		t.Fatal("source settings changed")
	}
	if err := p.remember(root); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(dir, dir+"-moved"); err != nil {
		t.Fatal(err)
	}
	p, err = storageAt(dir+"-moved", base, true)
	if err != nil || p.Root != p.Portable {
		t.Fatal("portable root did not follow launcher")
	}
	root = p.Root
	if err := prepareStorage(root); err != nil {
		t.Fatal(err)
	}
	if err := prepareStorage(root); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"inbox/private.txt", "desk-inbox/visitor.txt", "server-inbox/server.txt", "outbox/copy-1/photo.png"} {
		if string(storageBytes(t, filepath.Join(root, name))) != name {
			t.Fatalf("wrong contents for %s", name)
		}
	}
	for _, name := range []string{"desk-inbox/private.txt", "private/runtime", "private/reopen", "private/server.db-wal", "private/server.db-shm"} {
		if _, err := os.Lstat(filepath.Join(root, name)); !os.IsNotExist(err) {
			t.Fatalf("unexpected file %s", name)
		}
	}
	profile, err := config.LoadHostProfile(filepath.Join(root, "private/host.yaml"))
	if err != nil || profile.Resources[0].Path != filepath.Join(root, "inbox") || profile.Resources[1].Path != filepath.Join(root, "outbox/copy-1/photo.png") || profile.Visitor == nil || profile.Visitor.PasswordHash != hash || profile.Visitor.Resources[0].Path != filepath.Join(root, "desk-inbox") {
		t.Fatal("visitor and token profiles not preserved")
	}
	loaded, err := config.Load(filepath.Join(root, "private/config.yaml"))
	if err != nil || loaded.Database.Path != filepath.Join(root, "private/server.db") || loaded.Storage.Dirs[0].Path != filepath.Join(root, "server-inbox") || loaded.Storage.Dirs[1].Path != outside || bytes.Contains(storageBytes(t, filepath.Join(root, "private/settings.yaml")), []byte(hash)) {
		t.Fatal("service paths or credential separation changed")
	}
	copy, err := store.Open(loaded.Database.Path, 100)
	if err != nil {
		t.Fatal(err)
	}
	defer copy.DB.Close()
	var value string
	if err := copy.DB.QueryRow("SELECT value FROM snapshot").Scan(&value); err != nil || value != "committed" {
		t.Fatal("missing committed WAL data")
	}
}

func TestStorageCopyRefusals(t *testing.T) {
	dir, base := storageSandbox(t)
	old := filepath.Join(base, "FileTransitDesk")
	storageFile(t, filepath.Join(old, "inbox/keep"), "original")
	private := filepath.Join(old, "private")
	lock, err := instance.Acquire(filepath.Join(private, "server.db"))
	if err != nil {
		t.Fatal(err)
	}
	p, _ := storageAt(dir, base, true)
	if _, err := p.selectRoot(p.Portable, true); err == nil {
		t.Fatal("copied a live profile")
	}
	lock.Close()
	busy := filepath.Join(dir, "busy")
	storageFile(t, filepath.Join(busy, "unrelated"), "keep")
	for _, dst := range []string{old, filepath.Join(old, "inbox/sub"), busy} {
		if _, err := p.selectRoot(dst, true); err == nil {
			t.Fatalf("copied into %s", dst)
		}
	}
	if string(storageBytes(t, filepath.Join(busy, "unrelated"))) != "keep" {
		t.Fatal("unrelated data changed")
	}
	marker := filepath.Join(private, ".host-pending.json")
	storageFile(t, marker, "broken")
	if _, err := p.selectRoot(p.Portable, true); err == nil {
		t.Fatal("ignored unresolved transaction")
	}
	if err := os.Remove(marker); err != nil {
		t.Fatal(err)
	}
	storageFile(t, filepath.Join(private, "host.yaml"), "host: [secret_marker")
	if _, err := p.selectRoot(p.Portable, true); err == nil || strings.Contains(err.Error(), "secret_marker") {
		t.Fatal("leaked or accepted invalid profile")
	}
	if err := os.Remove(filepath.Join(private, "host.yaml")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(private, filepath.Join(old, "inbox/link")); err != nil {
		t.Skip("symlinks unavailable")
	}
	if _, err := p.selectRoot(p.Portable, true); err == nil {
		t.Fatal("followed inbox symlink")
	}
	if err := prepareStorage(p.Portable); err == nil {
		t.Fatal("opened incomplete copy")
	}
	if string(storageBytes(t, filepath.Join(old, "inbox/keep"))) != "original" {
		t.Fatal("source changed")
	}
}

func TestStorageLegacyAndCustomSelection(t *testing.T) {
	dir, base := storageSandbox(t)
	old := filepath.Join(base, "FileTransitDesk")
	storageFile(t, filepath.Join(old, "inbox/token-only"), "private")
	private := filepath.Join(old, "private")
	if err := os.Mkdir(private, 0700); err != nil {
		t.Fatal(err)
	}
	resource := config.Dir{ID: "old", Name: "old", Type: config.ResourceDirectory, Path: filepath.Join(old, "inbox"), AllowDownload: true}
	if err := config.SaveHostProfile(filepath.Join(private, "host.yaml"), "quick", "127.0.0.1", 17878, []config.Dir{resource}); err != nil {
		t.Fatal(err)
	}
	p, err := storageAt(dir, base, true)
	if err != nil {
		t.Fatal(err)
	}
	custom := filepath.Join(base, "custom")
	root, err := p.selectRoot(custom, true)
	if err != nil || root != custom {
		t.Fatal(root, err)
	}
	profile, err := config.LoadHostProfile(filepath.Join(root, "private/host.yaml"))
	if err != nil || profile.Visitor != nil || len(profile.Resources) != 1 || profile.Resources[0].Path != filepath.Join(root, "inbox") {
		t.Fatal("legacy resources became a visitor policy")
	}
	if _, err := os.Stat(filepath.Join(root, "desk-inbox")); !os.IsNotExist(err) {
		t.Fatal("migration unexpectedly initialized a visitor inbox")
	}
	// Simulate a read-only program directory without relying on chmod/ACLs
	// (which do not deny writes for an elevated build worker).
	if err := p.remember(root); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(p.marker); err != nil {
		t.Fatal(err)
	}
	if err := p.rememberUser(root, os.ErrPermission); err != nil {
		t.Fatal(err)
	}
	restored, err := storageAt(dir, base, false)
	if err != nil || restored.Root != custom || restored.marker != p.fallback {
		t.Fatal("did not restore the explicit custom directory")
	}
	if _, err := os.Stat(filepath.Join(dir, ".file-transit-desk.json")); !os.IsNotExist(err) {
		t.Fatal("per-user preference wrote to the application directory")
	}
	portable, err := p.selectRoot(p.Portable, true)
	if err != nil || p.remember(portable) != nil {
		t.Fatal("could not return to portable storage")
	}
	if err := os.Rename(dir, dir+"-moved"); err != nil {
		t.Fatal(err)
	}
	moved, err := storageAt(dir+"-moved", base, true)
	if err != nil || moved.Root != moved.Portable {
		t.Fatal("portable preference was stranded in the user directory")
	}
}
