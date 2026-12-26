package store

import (
	"database/sql"
	"errors"
	"strings"
)

var ErrAccountKeysUnavailable = errors.New("当前数据库尚未生成账号标识，请先启动一次账号服务。")

// Identical ownership test to IsHostGuest for active rows. Only the reserved
// name ever needs the single-row lookup; an ordinary account named guest is
// not, by itself, a shared identity.
const hostGuestPredicate = `CASE WHEN u.username='guest' THEN EXISTS(SELECT 1 FROM host_guest h WHERE h.slot=1 AND h.user_id=u.id) ELSE 0 END`

func (s *Store) migrateAccountKeys(tx *sql.Tx) error {
	// A key denotes an identity, not a credential. The insert trigger also
	// covers guest creation and old clients that omit the new column. Unlike
	// row IDs, the generated keys are independent across empty databases.
	if err := s.addColumnIfMissing(tx, "users", "access_key", `TEXT CHECK(access_key IS NULL OR (length(access_key)=32 AND access_key NOT GLOB '*[^0-9a-f]*'))`); err != nil {
		return err
	}
	_, err := tx.Exec(`
		CREATE TABLE IF NOT EXISTS host_guest (slot INTEGER PRIMARY KEY CHECK(slot=1), user_id INTEGER NOT NULL);
		CREATE UNIQUE INDEX IF NOT EXISTS idx_users_access_key ON users(access_key);
		UPDATE users SET access_key=lower(hex(randomblob(16))) WHERE access_key IS NULL;
		CREATE TRIGGER IF NOT EXISTS users_assign_access_key AFTER INSERT ON users WHEN NEW.access_key IS NULL
		BEGIN
			UPDATE users SET access_key=lower(hex(randomblob(16))) WHERE id=NEW.id;
		END;`)
	return err
}

// ValidateAccountKeys checks only newly selected identities. Existing inactive
// members can remain in a saved policy without blocking unrelated changes.
func (s *Store) ValidateAccountKeys(keys []string) error {
	if len(keys) == 0 {
		return nil
	}
	if s.legacyAccountKeys {
		return ErrAccountKeysUnavailable
	}
	invalid := errors.New("请选择当前可用的个人账号。")
	seen := make(map[string]bool, len(keys))
	args := make([]any, 0, len(keys))
	for _, key := range keys {
		if len(key) != 32 || strings.Trim(key, "0123456789abcdef") != "" {
			return invalid
		}
		if !seen[key] {
			seen[key] = true
			args = append(args, key)
		}
	}
	// Keep one consistent snapshot across batches on SQLite builds with a
	// small bind-variable limit. No per-user or per-request database lookups.
	tx, err := s.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for len(args) != 0 {
		n := min(500, len(args))
		var count int
		query := `SELECT count(*) FROM users u WHERE u.status='active' AND NOT (` + hostGuestPredicate + `) AND u.access_key IN (?` + strings.Repeat(",?", n-1) + `)`
		if err := tx.QueryRow(query, args[:n]...).Scan(&count); err != nil {
			return err
		}
		if count != n {
			return invalid
		}
		args = args[n:]
	}
	return tx.Commit()
}
