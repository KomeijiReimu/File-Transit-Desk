//go:build linux || darwin

package server

import (
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

func TestUploadRollbackReportsUnlinkFailure(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "owned.txt")
	if err := os.WriteFile(path, []byte("data"), 0600); err != nil {
		t.Fatal(err)
	}
	guard, err := openUploadGuard(path)
	if err != nil {
		t.Fatal(err)
	}
	defer guard.Close()
	info, err := guard.Stat()
	if err != nil {
		t.Fatal(err)
	}
	p := publishedUpload{path: path, parent: uploadParentInfo(dir), info: info, identity: uploadFileIdentity(guard), changed: uploadChangeStamp(guard)}
	called := false
	removed := p.removeWithUnlinkat(func(int, string, int) error {
		called = true
		return unix.EACCES
	})
	if !called || removed {
		t.Fatalf("unlink called=%v reported removed=%v", called, removed)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("failed unlink removed file: %v", err)
	}
}
