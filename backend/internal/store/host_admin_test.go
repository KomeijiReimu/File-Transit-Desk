package store

import (
	"testing"
	"time"
)

func TestHostAdminRenameRechecksAfterPreflight(t *testing.T) {
	st, err := Open(":memory:", 100)
	if err != nil {
		t.Fatal(err)
	}
	defer st.DB.Close()
	if err := st.CreateSession("admin-sid", time.Now().Add(time.Hour), "admin", "admin"); err != nil {
		t.Fatal(err)
	}
	const name = "KELVIN"
	if err := st.CheckHostAdminName(name); err != nil {
		t.Fatal(err)
	}
	// Registration admitted before drain can finish after a clean preflight.
	if _, err := st.CreateAccount("kelvin", "Kelvin", "unused", "pending"); err != nil {
		t.Fatal(err)
	}
	published := false
	_, err = st.ApplyHostChange(HostChange{ID: "rename", AdminChanged: true, NewAdminUsername: name}, func() error {
		published = true
		return nil
	})
	if err == nil || published || !st.SessionValid("admin-sid") {
		t.Fatalf("late conflict was not atomic: published=%t err=%v", published, err)
	}
}
