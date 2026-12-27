package store

import (
	"database/sql"
	"errors"
	"strings"
	"time"
	"unicode"
)

type HostChange struct {
	ID                 string
	AdminChanged       bool
	NewAdminUsername   string
	RemoteAdminChanged bool
	TOTPChanged        bool
	ResourceIDs        []string
	GuestHash          string
	DisableGuest       bool
}

func (s *Store) CheckHostAdminName(name string) error {
	return checkHostAdminName(s.DB.QueryRow, name)
}

func checkHostAdminName(queryRow func(string, ...any) *sql.Row, name string) error {
	// Ordinary usernames are ASCII and indexed with NOCASE. Account creation
	// also uses EqualFold, which folds e.g. the Kelvin sign to ASCII K.
	key := strings.Map(func(r rune) rune {
		if r > unicode.MaxASCII {
			if folded := unicode.SimpleFold(r); folded <= unicode.MaxASCII {
				return folded
			}
		}
		return r
	}, name)
	// Soft deletion retains the username and its unique reservation.
	var taken bool
	if err := queryRow(`SELECT EXISTS(SELECT 1 FROM users WHERE username=?)`, key).Scan(&taken); err != nil {
		return errors.New("无法核对管理员账号，请重试。")
	}
	if taken {
		return errors.New("该名称已由普通账号使用，请换一个管理员账号。")
	}
	return nil
}

// ApplyHostChange makes the SQLite commit the sole decision point. The caller
// must durably journal the old files before entry and sync new files in publish.
func (s *Store) ApplyHostChange(change HostChange, publish func() error) (bool, error) {
	tx, err := s.DB.Begin()
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`CREATE TABLE IF NOT EXISTS host_commit (slot INTEGER PRIMARY KEY CHECK(slot=1), id TEXT NOT NULL)`); err != nil {
		return false, err
	}
	if change.AdminChanged || change.RemoteAdminChanged {
		if err := revokeHostAdmin(tx); err != nil {
			return false, err
		}
	}
	if change.TOTPChanged {
		if err := revokeTOTP(tx); err != nil {
			return false, err
		}
	}
	if change.NewAdminUsername != "" {
		if err := checkHostAdminName(tx.QueryRow, change.NewAdminUsername); err != nil {
			return false, err
		}
	}
	for _, id := range change.ResourceIDs {
		for _, query := range []string{
			`UPDATE tokens SET revoked=1 WHERE dir_id=?1`,
			`DELETE FROM download_leases WHERE dir_id=?1 OR token_id IN (SELECT id FROM tokens WHERE dir_id=?1)`,
			`DELETE FROM upload_leases WHERE dir_id=?1`,
		} {
			if _, err := tx.Exec(query, id); err != nil {
				return false, err
			}
		}
	}
	enabled, err := applyHostGuest(tx, change)
	if err != nil {
		return false, err
	}
	if err := publish(); err != nil {
		return false, err
	}
	if _, err := tx.Exec(`INSERT OR REPLACE INTO host_commit(slot,id) VALUES(1,?)`, change.ID); err != nil {
		return false, err
	}
	return enabled, tx.Commit()
}

func applyHostGuest(tx *sql.Tx, change HostChange) (bool, error) {
	if _, err := tx.Exec(`CREATE TABLE IF NOT EXISTS host_guest (slot INTEGER PRIMARY KEY CHECK(slot=1), user_id INTEGER NOT NULL)`); err != nil {
		return false, err
	}
	u, err := scanAccount(tx.QueryRow(`SELECT ` + accountColumns + ` FROM users WHERE username='guest'`))
	now := time.Now().UTC()
	missing := errors.Is(err, sql.ErrNoRows)
	if err != nil && !missing {
		return false, err
	}
	if missing || u.Status == "deleted" {
		if change.GuestHash == "" {
			return false, nil
		}
		// Retire the name, never the identity. ':' cannot be entered through
		// ordinary registration, and the old user ID keeps its own history.
		if !missing {
			if _, err := tx.Exec(`UPDATE users SET username='deleted:guest:' || id WHERE id=? AND status='deleted'`, u.ID); err != nil {
				return false, err
			}
		}
		res, err := tx.Exec(`INSERT INTO users(username,display_name,password_hash,status,created_at,updated_at) VALUES ('guest','guest',?,'active',?,?)`, change.GuestHash, now, now)
		if err != nil {
			return false, err
		}
		id, err := res.LastInsertId()
		if err != nil {
			return false, err
		}
		_, err = tx.Exec(`INSERT OR REPLACE INTO host_guest(slot,user_id) VALUES(1,?)`, id)
		return true, err
	}
	var managed bool
	if err := tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM host_guest WHERE slot=1 AND user_id=?)`, u.ID).Scan(&managed); err != nil {
		return false, err
	}
	if !managed {
		if change.DisableGuest || change.GuestHash != "" {
			return false, errors.New("guest 已由普通账号使用，不能通过本机设置接管。请先在账号管理中处理该账号。")
		}
		return false, nil
	}
	if change.GuestHash == "" && (!change.DisableGuest || u.Status == "disabled") {
		return u.Status == "active", nil
	}
	status, hash := "active", change.GuestHash
	if change.DisableGuest {
		status, hash = "disabled", u.PasswordHash
	}
	if _, err := tx.Exec(`UPDATE users SET status=?, password_hash=?, auth_version=auth_version+1, updated_at=? WHERE id=?`, status, hash, now, u.ID); err != nil {
		return false, err
	}
	for _, query := range []string{`DELETE FROM sessions WHERE user_id=?`, `DELETE FROM download_leases WHERE user_id=?`, `DELETE FROM upload_leases WHERE user_id=? AND used_at IS NULL`} {
		if _, err := tx.Exec(query, u.ID); err != nil {
			return false, err
		}
	}
	return status == "active", nil
}

func (s *Store) IsHostGuest(id int64) (bool, error) {
	if id <= 0 {
		return false, nil
	}
	return s.hostGuestMatches(`u.id=? AND u.status!='deleted'`, id)
}

func (s *Store) HostGuestEnabled() (bool, error) {
	return s.hostGuestMatches(`u.status='active'`)
}

func (s *Store) hostGuestMatches(condition string, args ...any) (bool, error) {
	var enabled bool
	if err := s.DB.QueryRow(`SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='host_guest')`).Scan(&enabled); err != nil || !enabled {
		return false, err
	}
	err := s.DB.QueryRow(`SELECT EXISTS(SELECT 1 FROM users u JOIN host_guest h ON h.user_id=u.id WHERE h.slot=1 AND u.username='guest' AND `+condition+`)`, args...).Scan(&enabled)
	return enabled, err
}

// HostChangeCommitted also works after an interrupted first initialization,
// when no migration or host_commit table has been committed yet.
func HostChangeCommitted(path, id string) (bool, error) {
	db, err := sql.Open("sqlite3", path+"?_busy_timeout=5000")
	if err != nil {
		return false, err
	}
	defer db.Close()
	var exists bool
	if err := db.QueryRow(`SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='host_commit')`).Scan(&exists); err != nil || !exists {
		return false, err
	}
	err = db.QueryRow(`SELECT EXISTS(SELECT 1 FROM host_commit WHERE slot=1 AND id=?)`, id).Scan(&exists)
	return exists, err
}
