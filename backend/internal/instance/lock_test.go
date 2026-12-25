package instance

import (
	"path/filepath"
	"testing"
)

func TestDatabaseOwnership(t *testing.T) {
	path := filepath.Join(t.TempDir(), "private", "server.db")
	owner, err := Acquire(path)
	if err != nil {
		t.Fatal(err)
	}
	if other, err := Acquire(path); err == nil {
		other.Close()
		t.Fatal("second instance acquired active database")
	}
	if err := owner.Close(); err != nil {
		t.Fatal(err)
	}
	next, err := Acquire(path)
	if err != nil {
		t.Fatal(err)
	}
	next.Close()
}
