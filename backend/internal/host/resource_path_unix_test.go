//go:build !windows

package host

import (
	"os"
	"path/filepath"
	"testing"

	"filetrans-backend/internal/config"
)

func TestHostRejectsAmbiguousResourcePaths(t *testing.T) {
	root := t.TempDir()
	c := newHost(t, filepath.Join(root, "app"))
	profile := c.State().Settings
	file := filepath.Join(root, "报告 1")
	for _, suffix := range []string{"", " ", "\n", "\ufffd"} {
		if err := os.WriteFile(file+suffix, []byte("test"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	alias := filepath.Join(root, "alias")
	if err := os.Symlink(file+" ", alias); err != nil {
		t.Fatal(err)
	}
	profile.Resources = []config.Dir{{ID: "report", Type: config.ResourceFile, AllowDownload: true}}
	for _, path := range []string{file + " ", file + "\n", file + "\ufffd", alias} {
		profile.Resources[0].Path = path
		if err := c.Save(profile); err == nil || c.State().Settings.Resources[0].ID != "inbox" {
			t.Fatalf("ambiguous path %q changed the active selection", path)
		}
	}
	profile.Resources[0].Path = file
	if err := c.Save(profile); err != nil {
		t.Fatal(err)
	}
	if got := c.State().Settings.Resources[0].Path; filepath.Base(got) != filepath.Base(file) {
		t.Fatalf("renamed %q to %q", file, got)
	}
}
