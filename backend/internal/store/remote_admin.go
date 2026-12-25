package store

import "database/sql"

// RevokeRemoteAdminAccess runs before the account server accepts requests.
// Do not use ApplyHostChange: switching off Web administration must not change
// the managed guest account, host commit marker or public links.
func (s *Store) RevokeRemoteAdminAccess() error {
	tx, err := s.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := revokeHostAdmin(tx); err != nil {
		return err
	}
	return tx.Commit()
}

// Shared by startup and the host save transaction. Revoke operations before
// removing their owner records. Role-tagged session leases may have outlived
// the issuing session; legacy leases may have only a session ID.
func revokeHostAdmin(tx *sql.Tx) error {
	for _, query := range []string{
		`DELETE FROM upload_operations WHERE token_id IS NULL AND (
			session_id IN (SELECT id FROM sessions WHERE role='admin') OR
			lease_id IN (SELECT id FROM upload_leases WHERE source='session' AND role='admin'))`,
		`DELETE FROM download_leases WHERE source='session' AND
			(role='admin' OR session_id IN (SELECT id FROM sessions WHERE role='admin'))`,
		`DELETE FROM upload_leases WHERE source='session' AND
			(role='admin' OR session_id IN (SELECT id FROM sessions WHERE role='admin'))`,
		`DELETE FROM sessions WHERE role='admin'`,
	} {
		if _, err := tx.Exec(query); err != nil {
			return err
		}
	}
	return nil
}
