package store

import (
	"crypto/sha256"
	"database/sql"
)

// CheckTOTPBinding runs before serving account requests. The digest detects
// an offline key replacement without keeping a second copy of the secret.
func (s *Store) CheckTOTPBinding(enabled bool, secret string) error {
	tx, err := s.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`CREATE TABLE IF NOT EXISTS totp_binding (slot INTEGER PRIMARY KEY CHECK(slot=1), digest BLOB NOT NULL)`); err != nil {
		return err
	}
	digest := sha256.Sum256([]byte(secret))
	// An upgraded database has no binding to prove that its existing grants
	// were issued under this key. Retire them once, in the same transaction.
	var changed bool
	if err := tx.QueryRow(`SELECT NOT EXISTS(SELECT 1 FROM totp_binding WHERE slot=1 AND digest=?)`, digest[:]).Scan(&changed); err != nil {
		return err
	}
	if !enabled || changed {
		if err := revokeTOTP(tx); err != nil {
			return err
		}
	}
	if changed {
		if _, err := tx.Exec(`INSERT OR REPLACE INTO totp_binding(slot,digest) VALUES (1,?)`, digest[:]); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s *Store) RevokeTOTPAccess() error {
	tx, err := s.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := revokeTOTP(tx); err != nil {
		return err
	}
	return tx.Commit()
}

// In an account database only TOTP issues user leases without a user_id.
// Leases may outlive logout; operations can outlive even the issuing lease.
func revokeTOTP(tx *sql.Tx) error {
	const sessions = `SELECT id FROM sessions WHERE role='user' AND user_id IS NULL AND auth_method IN ('totp','legacy')`
	const leases = `source='session' AND user_id IS NULL AND (role='user' OR session_id IN (` + sessions + `))`
	for _, query := range []string{
		`DELETE FROM upload_operations WHERE token_id IS NULL AND (totp_owner=1 OR session_id IN (` + sessions + `) OR lease_id IN (SELECT id FROM upload_leases WHERE ` + leases + `))`,
		`DELETE FROM download_leases WHERE ` + leases,
		`DELETE FROM upload_leases WHERE ` + leases,
		`DELETE FROM sessions WHERE id IN (` + sessions + `)`,
	} {
		if _, err := tx.Exec(query); err != nil {
			return err
		}
	}
	return nil
}
