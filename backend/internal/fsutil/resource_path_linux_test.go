package fsutil

import (
	"os"
	"path/filepath"
	"testing"
)

func TestListDirectoryOmitsLossyFileNames(t *testing.T) {
	base := t.TempDir()
	for _, name := range []string{"a\xffb", "a\ufffdb", `a\b`, "a b"} {
		if err := os.WriteFile(filepath.Join(base, name), nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	page, err := ListDirectory(base, "", ListOptions{Page: 1, PageSize: 10, ScanLimit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Entries) != 2 || page.Entries[0].Path != "a b" || page.Entries[1].Path != "a\ufffdb" {
		t.Fatalf("unexpected visible paths: %+v", page.Entries)
	}
}
