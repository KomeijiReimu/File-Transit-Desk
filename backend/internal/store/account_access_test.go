package store

import (
	"database/sql"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func openAccountKeyStore(t *testing.T, path string) *Store {
	t.Helper()
	s, err := Open(path, 100)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.DB.Close() })
	return s
}

func checkAccountKey(t *testing.T, u AccountUser) {
	t.Helper()
	if len(u.AccessKey) != 32 || strings.Trim(u.AccessKey, "0123456789abcdef") != "" {
		t.Fatalf("unexpected account key for id %d: %q", u.ID, u.AccessKey)
	}
}

func TestAccountKeysOfflineLegacyMigrationAndSnapshot(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "legacy.db")
	if missing, err := OpenDeskAccounts(path, 100); err == nil {
		_ = missing.DB.Close()
		t.Fatal("offline opening created database")
	}
	db, err := sql.Open("sqlite3", path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL COLLATE NOCASE UNIQUE,
		display_name TEXT NOT NULL, status TEXT NOT NULL, password_hash TEXT NOT NULL,
		auth_version INTEGER NOT NULL DEFAULT 1, created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL);
		INSERT INTO users(username,display_name,status,password_hash,created_at,updated_at) VALUES ('alice','Alice','active','unused',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	offline, err := OpenDeskAccounts(path, 100)
	if err != nil {
		t.Fatal(err)
	}
	defer offline.DB.Close()
	users, total, err := offline.Accounts("", "", 1, 20)
	if err != nil || total != 1 || len(users) != 1 || users[0].AccessKey != "" {
		t.Fatalf("offline list: %+v %v", users, err)
	}
	name := "Renamed"
	if got, err := offline.UpdateAccount(users[0].ID, &name, nil, "", nil); err != nil || got.AccessKey != "" || got.DisplayName != name {
		t.Fatalf("legacy edit: %+v %v", got, err)
	}
	if u, err := offline.CreateAccount("bob", "Bob", "unused", "pending"); err != nil || u.AccessKey != "" {
		t.Fatalf("legacy create: %+v %v", u, err)
	}
	if err := offline.ValidateAccountKeys(nil); err != nil {
		t.Fatal(err)
	}
	if err := offline.ValidateAccountKeys([]string{strings.Repeat("a", 32)}); !errors.Is(err, ErrAccountKeysUnavailable) {
		t.Fatalf("legacy key validation: %v", err)
	}
	if columnExists(t, offline.DB, "users", "access_key") {
		t.Fatal("offline handle migrated users")
	}
	if err := offline.DB.Close(); err != nil {
		t.Fatal(err)
	}
	st := openAccountKeyStore(t, path)
	first, err := st.AccountByUsername("alice")
	if err != nil {
		t.Fatal(err)
	}
	second, err := st.AccountByUsername("bob")
	if err != nil {
		t.Fatal(err)
	}
	checkAccountKey(t, first)
	checkAccountKey(t, second)
	if first.AccessKey == second.AccessKey {
		t.Fatal("same key for two old accounts")
	}
	if err := st.Migrate(); err != nil {
		t.Fatal(err)
	}
	if got, err := st.Account(first.ID); err != nil || got.AccessKey != first.AccessKey {
		t.Fatal("second migration changed key")
	}
	copyPath := filepath.Join(root, "copy.db")
	if _, err := st.DB.Exec(`VACUUM INTO ?`, copyPath); err != nil {
		t.Fatal(err)
	}
	if err := st.DB.Close(); err != nil {
		t.Fatal(err)
	}
	for _, dbPath := range []string{path, copyPath} {
		s, err := OpenDeskAccounts(dbPath, 100)
		if err != nil {
			t.Fatal(err)
		}
		got, err := s.Account(first.ID)
		if err != nil || got.AccessKey != first.AccessKey {
			t.Fatalf("snapshot identity: %v", err)
		}
		if err := s.ValidateAccountKeys([]string{first.AccessKey}); err != nil {
			t.Fatal(err)
		}
		created, err := s.CreateAccount("new", "New", "unused", "active")
		if err != nil {
			t.Fatal(err)
		}
		checkAccountKey(t, created)
		_ = s.DB.Close()
	}
	rebuilt := openAccountKeyStore(t, filepath.Join(root, "rebuilt.db"))
	replacement, err := rebuilt.CreateAccount(first.Username, first.DisplayName, "unused", "active")
	if err != nil || replacement.ID != first.ID || replacement.AccessKey == first.AccessKey {
		t.Fatal("empty database reused a former identity")
	}
	if err := rebuilt.ValidateAccountKeys([]string{first.AccessKey}); err == nil {
		t.Fatal("accepted identity from a different database")
	}
}

func TestAccountKeysEligibilitySessionAndGuest(t *testing.T) {
	s := openAccountKeyStore(t, filepath.Join(t.TempDir(), "service.db"))
	create := func(name, status string) AccountUser {
		t.Helper()
		u, err := s.CreateAccount(name, "Same display name", "unused", status)
		if err != nil {
			t.Fatal(err)
		}
		checkAccountKey(t, u)
		return u
	}
	personal := create("alice", "active")
	ordinaryGuest := create("guest", "active")
	for _, status := range []string{"pending", "disabled", "deleted"} {
		u := create(status, status)
		if err := s.ValidateAccountKeys([]string{personal.AccessKey, u.AccessKey}); err == nil {
			t.Fatalf("accepted %s member", status)
		}
	}
	if err := s.ValidateAccountKeys([]string{personal.AccessKey, ordinaryGuest.AccessKey, personal.AccessKey}); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"", "alice", "1", "Same display name", strings.Repeat("F", 32)} {
		if err := s.ValidateAccountKeys([]string{bad}); err == nil {
			t.Fatalf("accepted %q", bad)
		}
	}
	login := func(u AccountUser, id string, want string) {
		t.Helper()
		until := time.Now().Add(time.Hour)
		if err := s.CreateAccountSession(id, until, until, u); err != nil {
			t.Fatal(err)
		}
		sess, err := s.Session(id)
		if err != nil || sess.AccountKey != want {
			t.Fatalf("session for %s: key=%q err=%v", id, sess.AccountKey, err)
		}
		data, err := json.Marshal(sess)
		if err != nil || strings.Contains(string(data), u.AccessKey) {
			t.Fatalf("session exposed key: %s", data)
		}
	}
	login(personal, "personal", personal.AccessKey)
	login(ordinaryGuest, "ordinary", ordinaryGuest.AccessKey)
	name := "Renamed"
	changed, err := s.UpdateAccount(personal.ID, &name, nil, "new hash", nil)
	if err != nil || changed.AccessKey != personal.AccessKey {
		t.Fatal("password or name edit replaced the identity")
	}
	if _, err := s.Session("personal"); !errors.Is(err, sql.ErrNoRows) {
		t.Fatal("password change did not revoke session")
	}
	deleted := "deleted"
	if _, err := s.UpdateAccount(ordinaryGuest.ID, nil, &deleted, "", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ApplyHostChange(HostChange{ID: "rotate", GuestHash: "new"}, func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	managed, err := s.AccountByUsername("guest")
	if err != nil {
		t.Fatal(err)
	}
	checkAccountKey(t, managed)
	if managed.AccessKey == ordinaryGuest.AccessKey {
		t.Fatal("guest recreation inherited key")
	}
	for _, key := range []string{managed.AccessKey, ordinaryGuest.AccessKey} {
		if err := s.ValidateAccountKeys([]string{key}); err == nil {
			t.Fatal("shared or deleted account eligible")
		}
	}
	login(managed, "managed", "")
	if err := s.CreateSession("totp", time.Now().Add(time.Hour), "user", "alice"); err != nil {
		t.Fatal(err)
	}
	if sess, err := s.Session("totp"); err != nil || sess.AccountKey != "" {
		t.Fatal("non-account session inherited a key")
	}
}
