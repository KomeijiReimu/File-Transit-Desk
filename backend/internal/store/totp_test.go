package store

import (
	"database/sql"
	"errors"
	"path/filepath"
	"testing"
	"time"
)

func TestFirstTOTPBindingRetiresUnverifiedGrantsOnce(t *testing.T) {
	path := filepath.Join(t.TempDir(), "upgrade.db")
	open := func() *Store {
		t.Helper()
		st, err := Open(path, 100)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { st.DB.Close() })
		return st
	}
	st := open()
	until := time.Now().Add(time.Hour)
	for _, id := range []string{"totp", "legacy", "admin"} {
		role := "user"
		if id == "admin" {
			role = "admin"
		}
		if err := st.CreateSession(id, until, role, ""); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := st.DB.Exec(`UPDATE sessions SET auth_method='legacy' WHERE id=?`, hashSessionID("legacy")); err != nil {
		t.Fatal(err)
	}
	user, err := st.CreateAccount("alice", "Alice", "unused", "active")
	if err != nil {
		t.Fatal(err)
	}
	if err := st.CreateAccountSession("personal", until, until, user); err != nil {
		t.Fatal(err)
	}
	if err := st.CreateDownloadLease(&DownloadLease{Hash: "download", Source: "session", SessionID: sql.NullString{String: hashSessionID("legacy"), Valid: true}, FileMtime: time.Now(), FileSHA256: sql.NullString{Valid: true}, ExpiresAt: until}); err != nil {
		t.Fatal(err)
	}
	up := UploadLease{Hash: "upload", SessionID: "logged-out", Role: "user", ExpiresAt: until}
	if err := st.CreateUploadLease(&up); err != nil {
		t.Fatal(err)
	}
	// Old receipts have no totp_owner flag. Only a surviving session or
	// lease can establish ownership; do not guess for an orphan receipt.
	if _, err := st.DB.Exec(`INSERT INTO upload_operations(lease_id,session_id,credential_hash,state,retain_until,token_id) VALUES
		(?, 'logged-out','via-lease','ready',?2,NULL),
		(101,?3,'via-session','ready',?2,NULL),
		(102,'unknown','orphan','ready',?2,NULL),
		(103,?4,'personal','ready',?2,NULL),
		(104,NULL,'public','ready',?2,1)`, up.ID, until.Unix(), hashSessionID("totp"), hashSessionID("personal")); err != nil {
		t.Fatal(err)
	}
	if err := st.DB.Close(); err != nil {
		t.Fatal(err)
	}
	const replacement = "MFRGGZDFMZTWQ2LK"
	st = open()
	if err := st.CheckTOTPBinding(true, replacement); err != nil {
		t.Fatal(err)
	}
	if st.SessionValid("totp") || st.SessionValid("legacy") || !st.SessionValid("personal") || !st.SessionValid("admin") {
		t.Fatal("first binding did not isolate shared sessions")
	}
	if _, err := st.DownloadLeaseByHash("download"); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("legacy download: %v", err)
	}
	if _, err := st.UploadLeaseByHash("upload"); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("logged-out upload: %v", err)
	}
	for _, key := range []string{"via-lease", "via-session", "orphan", "personal", "public"} {
		_, err := st.UploadOperation(key)
		revoked := key == "via-lease" || key == "via-session"
		if revoked && !errors.Is(err, sql.ErrNoRows) || !revoked && err != nil {
			t.Fatalf("receipt %s: %v", key, err)
		}
	}
	if err := st.CreateSession("new", until, "user", ""); err != nil {
		t.Fatal(err)
	}
	if err := st.DB.Close(); err != nil {
		t.Fatal(err)
	}
	st = open()
	if err := st.CheckTOTPBinding(true, replacement); err != nil || !st.SessionValid("new") {
		t.Fatalf("same-key restart revoked a new session: %v", err)
	}
}
