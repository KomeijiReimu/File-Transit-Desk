package store

import (
	"database/sql"
	"errors"
	"time"
)

var ErrUploadOperationConflict = errors.New("upload operation cannot be reused")

const uploadStatusRetention = 24 * time.Hour

// Operations outlive the single-use leases removed by ordinary maintenance.
// lease_id is also the attempt generation: stale callbacks cannot mutate a retry.
// A NULL reservation means no quota was taken; zero means one use for an empty file.
const uploadOperationSchema = `
CREATE TABLE IF NOT EXISTS upload_operations (
  lease_id INTEGER PRIMARY KEY,
  operation_key TEXT UNIQUE,
  credential_hash TEXT UNIQUE,
  target_hash TEXT,
  session_id TEXT,
  token_id INTEGER,
  reserved_bytes INTEGER,
  state TEXT NOT NULL,
  file_name TEXT NOT NULL DEFAULT '',
  retain_until INTEGER
);
CREATE INDEX IF NOT EXISTS upload_operations_state ON upload_operations(state, retain_until);
CREATE INDEX IF NOT EXISTS upload_operations_token ON upload_operations(token_id);
CREATE TABLE IF NOT EXISTS multipart_upload_reservations (
  permit_id TEXT PRIMARY KEY,
  token_id INTEGER NOT NULL,
  token_hash TEXT NOT NULL,
  path TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS multipart_upload_token ON multipart_upload_reservations(token_id);
CREATE TRIGGER IF NOT EXISTS upload_operation_refund
BEFORE UPDATE OF state ON upload_operations
WHEN OLD.state='uploading' AND NEW.state IN ('cancelled','failed') AND OLD.reserved_bytes IS NOT NULL
BEGIN
  UPDATE tokens SET uses=max(0, uses-1), uploaded_bytes=max(0, uploaded_bytes-OLD.reserved_bytes)
    WHERE id=OLD.token_id;
END;`

func uploadChanged(res sql.Result, err error) error {
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err == nil && n != 1 {
		return sql.ErrNoRows
	}
	return err
}

func createUploadOperation(tx *sql.Tx, lease *UploadLease) error {
	// New public tokens always have a TTL. Bound the history of legacy perpetual
	// tokens too, without discarding an idempotency key for a usable credential.
	if lease.TokenID.Valid {
		var valid bool
		err := tx.QueryRow(`SELECT CASE WHEN expires_at IS NOT NULL THEN 1 ELSE NOT EXISTS (
			SELECT 1 FROM upload_operations WHERE token_id=? AND operation_key<>? LIMIT 1 OFFSET 99999) END
			FROM tokens WHERE id=? AND type='upload' AND revoked=0 AND (expires_at IS NULL OR datetime(expires_at)>datetime('now'))`, lease.TokenID, lease.OperationKey, lease.TokenID).Scan(&valid)
		if err != nil || !valid {
			if err == nil || errors.Is(err, sql.ErrNoRows) {
				return ErrUploadOperationConflict
			}
			return err
		}
	}
	// Retire an expired generation in the same transaction. A delayed request
	// may have captured its reservation timestamp before the expiry boundary.
	if _, err := tx.Exec(`DELETE FROM upload_leases WHERE id=(SELECT lease_id FROM upload_operations
		WHERE operation_key=? AND state='ready') AND datetime(expires_at)<=datetime('now')`, lease.OperationKey); err != nil {
		return err
	}
	err := uploadChanged(tx.Exec(`INSERT INTO upload_operations
		(lease_id, operation_key, credential_hash, target_hash, session_id, token_id, state, retain_until, totp_owner)
		VALUES(?,?,?,?,?,?,'ready',?,EXISTS(SELECT 1 FROM sessions WHERE id=?5 AND auth_method IN ('totp','legacy') AND role='user' AND user_id IS NULL))
		ON CONFLICT(operation_key) DO UPDATE SET lease_id=excluded.lease_id,
		  credential_hash=excluded.credential_hash, totp_owner=excluded.totp_owner, state='ready', reserved_bytes=NULL,
		  retain_until=excluded.retain_until, file_name=''
		WHERE target_hash=excluded.target_hash AND (state IN ('cancelled','failed') OR
		  (state='ready' AND NOT EXISTS (SELECT 1 FROM upload_leases WHERE id=upload_operations.lease_id)))`,
		lease.ID, lease.OperationKey, lease.OperationTokenHash, lease.OperationTarget, lease.SessionID, lease.TokenID, lease.ExpiresAt.Add(uploadStatusRetention).Unix()))
	if errors.Is(err, sql.ErrNoRows) {
		return ErrUploadOperationConflict
	}
	return err
}

type UploadOperation struct {
	LeaseID  int64  `json:"-"`
	State    string `json:"state"`
	FileName string `json:"fileName,omitempty"`
}

func (s *Store) UploadOperation(hash string) (UploadOperation, error) {
	var op UploadOperation
	err := s.DB.QueryRow(`SELECT lease_id,
		CASE WHEN state='ready' AND NOT EXISTS (SELECT 1 FROM upload_leases WHERE id=lease_id AND datetime(expires_at)>datetime('now')) THEN 'failed' ELSE state END,
		file_name FROM upload_operations WHERE credential_hash=? AND
		(state IN ('uploading','committing') OR retain_until>?)`, hash, time.Now().Unix()).Scan(&op.LeaseID, &op.State, &op.FileName)
	return op, err
}

// Reserve quota and record its owner in one transaction. Cancellation, failure
// and startup recovery all refund via the same guarded state transition.
func (s *Store) ReserveUploadQuota(lease UploadLease, maxBytes int64) (Token, error) {
	tx, err := s.DB.Begin()
	if err != nil {
		return Token{}, err
	}
	defer tx.Rollback()
	if err := uploadChanged(tx.Exec(`UPDATE upload_operations SET reserved_bytes=?
		WHERE lease_id=? AND token_id=? AND state='uploading' AND reserved_bytes IS NULL`, lease.FileSize, lease.ID, lease.TokenID)); err != nil {
		return Token{}, err
	}
	t, err := reserveTokenByID(tx, lease.TokenID.Int64, "upload", time.Now(), lease.FileSize, maxBytes)
	if err != nil {
		return Token{}, err
	}
	return t, tx.Commit()
}

func (s *Store) CancelUploadOperation(leaseID int64) error {
	tx, err := s.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	now := time.Now()
	if err := uploadChanged(tx.Exec(`UPDATE upload_operations SET state='cancelled', reserved_bytes=NULL, retain_until=?
		WHERE lease_id=? AND state IN ('ready','uploading')`, now.Add(uploadStatusRetention).Unix(), leaseID)); err != nil {
		return err
	}
	// Invalidate even an unredeemed lease before a retry can replace this row.
	if _, err := tx.Exec(`UPDATE upload_leases SET used_at=? WHERE id=? AND used_at IS NULL`, now, leaseID); err != nil {
		return err
	}
	return tx.Commit()
}

// Persist the fence BEFORE publication. Explicit deletion/revocation still
// wins, but natural expiry and max uses are admission checks, not timeouts.
func (s *Store) BeginUploadCommit(leaseID int64) error {
	return uploadChanged(s.DB.Exec(`UPDATE upload_operations SET state='committing'
		WHERE lease_id=? AND state='uploading' AND (token_id IS NULL OR
		(reserved_bytes IS NOT NULL AND EXISTS (SELECT 1 FROM tokens WHERE id=token_id
		AND type='upload' AND revoked=0)))`, leaseID))
}

// Only a known unsuccessful no-replace attempt may lower the commit fence.
func (s *Store) UploadNotPublished(leaseID int64) error {
	return uploadChanged(s.DB.Exec(`UPDATE upload_operations SET state='uploading' WHERE lease_id=? AND state='committing'`, leaseID))
}

const completeUploadSQL = `UPDATE upload_operations SET state='completed', file_name=?, reserved_bytes=NULL, retain_until=?
	WHERE lease_id=? AND state='committing'`

// CompleteRawUpload acknowledges publication and records both events in one
// durable transaction. The state CAS precedes the inserts: even a second call
// following an ambiguous COMMIT cannot append duplicate audit events.
func (s *Store) CompleteRawUpload(leaseID int64, name, ip, uploadDetail, useDetail string) error {
	tx, err := s.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	now := time.Now()
	if err := uploadChanged(tx.Exec(completeUploadSQL, name, now.Add(uploadStatusRetention).Unix(), leaseID)); err != nil {
		return err
	}
	res, err := tx.Exec(`INSERT INTO audit_logs(action, ip, detail, created_at) VALUES
		('upload', ?, ?, ?), ('upload_lease_use', ?, ?, ?)`,
		ip, sanitizeAuditDetail(uploadDetail), now, ip, sanitizeAuditDetail(useDetail), now)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil {
		return err
	} else if n != 2 {
		return errors.New("incomplete raw upload audit")
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	// Retention runs outside the transaction and cannot undo the receipt.
	_ = s.auditMaintenanceAfterWrites(2)
	return nil
}

// An uncertain COMMIT may have persisted the receipt. Only fence an unresolved
// publication; do not replay audit inserts, refund quota or undo completion.
func (s *Store) MarkUploadCommitUnknown(leaseID int64) error {
	_, err := s.DB.Exec(`UPDATE upload_operations SET state='unknown', reserved_bytes=NULL, retain_until=?
		WHERE lease_id=? AND state='committing'`, time.Now().Add(uploadStatusRetention).Unix(), leaseID)
	return err
}

func (s *Store) FinishUploadOperation(leaseID int64, name string) error {
	until := time.Now().Add(uploadStatusRetention).Unix()
	if name != "" {
		return uploadChanged(s.DB.Exec(completeUploadSQL, name, until, leaseID))
	}
	// An error after promotion (e.g. malformed multipart trailer) does not
	// establish non-publication. Never enable a retry or refund in that case.
	_, err := s.DB.Exec(`UPDATE upload_operations SET state=CASE state WHEN 'uploading' THEN 'failed' ELSE 'unknown' END,
		reserved_bytes=NULL, retain_until=? WHERE lease_id=? AND state IN ('uploading','committing')`, until, leaseID)
	return err
}

// RecoverUploadOperations runs only when starting the exclusive upload server,
// never on a settings/inspection connection or during periodic maintenance.
// A crash in the filesystem/SQLite gap cannot be resolved by checking a path.
func (s *Store) RecoverUploadOperations() error {
	if s == nil || s.DB == nil {
		return errors.New("store is not initialized")
	}
	// A legacy request may already have published one or more files. Drop
	// stale maintenance pins on startup, never infer a refund after a crash.
	if _, err := s.DB.Exec(`DELETE FROM multipart_upload_reservations`); err != nil {
		return err
	}
	_, err := s.DB.Exec(`UPDATE upload_operations SET state=CASE state WHEN 'uploading' THEN 'failed' ELSE 'unknown' END,
		reserved_bytes=NULL, retain_until=? WHERE state IN ('uploading','committing')`, time.Now().Add(uploadStatusRetention).Unix())
	return err
}

func (s *Store) pruneUploadOperations(now time.Time) error {
	// Strip status capabilities and private filenames after the polling window.
	// Keep deduplication keys only for the lifetime of the issuing principal.
	if _, err := s.DB.Exec(`UPDATE upload_operations SET credential_hash=NULL, file_name=''
		WHERE retain_until<=? AND state NOT IN ('uploading','committing') AND credential_hash IS NOT NULL`, now.Unix()); err != nil {
		return err
	}
	_, err := s.DB.Exec(`DELETE FROM upload_operations WHERE retain_until<=? AND state NOT IN ('uploading','committing') AND
		(operation_key IS NULL OR (NOT EXISTS (SELECT 1 FROM sessions WHERE id=session_id AND datetime(expires_at)>datetime(?)) AND
		NOT EXISTS (SELECT 1 FROM tokens WHERE id=token_id AND revoked=0 AND (expires_at IS NULL OR datetime(expires_at)>datetime(?)))))`, now.Unix(), now, now)
	return err
}
