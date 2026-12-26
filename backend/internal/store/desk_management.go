package store

import (
	"database/sql"
	"net/url"
	"path/filepath"
	"strings"
	"time"
)

// Unlike Open, offline account management must neither create nor migrate a
// database. mode=rw also fails closed if the file vanishes after host checks.
func OpenDeskAccounts(path string, retain int) (*Store, error) {
	name := filepath.ToSlash(path)
	if !strings.HasPrefix(name, "/") {
		name = "/" + name // Windows drive letter
	}
	u := url.URL{Scheme: "file", Path: name, RawQuery: "mode=rw&_foreign_keys=on&_busy_timeout=5000"}
	db, err := sql.Open("sqlite3", u.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if err := db.Ping(); err != nil {
		_ = db.Close()
		return nil, err
	}
	s := &Store{DB: db}
	// Detect schema capabilities once, without running migrations or minting
	// disposable identifiers for a pre-upgrade database.
	if err := db.QueryRow(`SELECT NOT EXISTS(SELECT 1 FROM pragma_table_info('users') WHERE name='access_key')`).Scan(&s.legacyAccountKeys); err != nil {
		_ = db.Close()
		return nil, err
	}
	// Offline handles are short-lived; a periodic counter would never fire.
	s.SetAuditPolicy(retain, 1)
	return s, nil
}

type DeskSession struct {
	Name       string    `json:"name"`
	Method     string    `json:"method"`
	LastSeenAt time.Time `json:"lastSeenAt"`
	ExpiresAt  time.Time `json:"expiresAt"`
}

// Use the same account version and domain predicates as Session and auth.
// Compare both deadlines at full precision; idle grace is heartbeat-only.
func (s *Store) DeskSessions(visitor bool, now time.Time) ([]DeskSession, error) {
	rows, err := s.DB.Query(`SELECT CASE WHEN s.user_id IS NULL THEN s.name ELSE u.display_name END,
		s.auth_method, s.last_seen_at, s.expires_at, s.idle_expires_at
		FROM sessions s LEFT JOIN users u ON s.user_id=u.id
		WHERE (s.user_id IS NULL OR (u.status='active' AND u.auth_version=s.auth_version))
		AND ((? AND s.auth_method='visitor' AND s.role='user' AND s.user_id IS NULL)
			OR (NOT ? AND s.auth_method!='visitor'))
		ORDER BY datetime(s.last_seen_at) DESC`, visitor, visitor)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]DeskSession, 0)
	for rows.Next() {
		var session DeskSession
		var idle time.Time
		if err := rows.Scan(&session.Name, &session.Method, &session.LastSeenAt, &session.ExpiresAt, &idle); err != nil {
			return nil, err
		}
		if idle.Before(session.ExpiresAt) {
			session.ExpiresAt = idle
		}
		if now.Before(session.ExpiresAt) {
			out = append(out, session)
		}
	}
	return out, rows.Err()
}
