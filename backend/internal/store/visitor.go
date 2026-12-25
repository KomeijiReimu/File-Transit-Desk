package store

import (
	"errors"
	"time"
)

var ErrVisitorSessionLimit = errors.New("visitor session limit reached")

// The host owns a separate memory store per run. Count and insert in one
// statement so concurrent visits cannot exceed the cap. Normal session
// maintenance reclaims expired rows after the heartbeat grace period.
func (s *Store) CreateVisitorSession(id string, now, expires, idle time.Time, limit int) (Session, error) {
	sess := Session{
		ID: hashSessionID(id), Role: "user", Name: "访客", AuthMethod: "visitor",
		CreatedAt: now, LastSeenAt: now, ExpiresAt: expires, IdleExpiresAt: idle,
	}
	res, err := s.DB.Exec(`INSERT INTO sessions(id, expires_at, idle_expires_at, last_seen_at, created_at, role, name, auth_method)
		SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM sessions) < ?`,
		sess.ID, expires, idle, now, now, sess.Role, sess.Name, sess.AuthMethod, limit)
	if err != nil {
		return Session{}, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return Session{}, err
	}
	if n == 0 {
		return Session{}, ErrVisitorSessionLimit
	}
	return sess, nil
}
