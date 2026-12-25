package store

import "time"

// A public form can contain multiple files but consumes a single use. Pin the
// exact token and subdirectory in the same transaction as quota admission.
func (s *Store) ReserveMultipartUpload(permitID string, expected Token, size, maxBytes int64) error {
	tx, err := s.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	t, err := reserveTokenByID(tx, expected.ID, "upload", time.Now(), size, maxBytes)
	if err != nil {
		return err
	}
	if t.Hash != expected.Hash || t.DirID != expected.DirID || t.ResourceFingerprint != expected.ResourceFingerprint || t.Path != expected.Path {
		return ErrTokenNotUsable
	}
	if _, err := tx.Exec(`INSERT INTO multipart_upload_reservations(permit_id,token_id,token_hash,path) VALUES(?,?,?,?)`, permitID, t.ID, t.Hash, t.Path); err != nil {
		return err
	}
	return tx.Commit()
}

// Expiration and max uses only govern admission. A deleted, revoked or
// retargeted token cannot publish, even after the first file in a request.
func (s *Store) MultipartUploadTarget(permitID, ownerID, dirID, fingerprint string) (string, error) {
	var path string
	err := s.DB.QueryRow(`SELECT r.path FROM multipart_upload_reservations r JOIN tokens t
		ON t.id=r.token_id AND t.token_hash=r.token_hash AND t.path=r.path
		WHERE r.permit_id=? AND t.id=? AND t.type='upload' AND t.revoked=0
		AND t.dir_id=? AND t.resource_fingerprint=?`, permitID, ownerID, dirID, fingerprint).Scan(&path)
	return path, err
}

func (s *Store) ReleaseMultipartUpload(permitID string) error {
	_, err := s.DB.Exec(`DELETE FROM multipart_upload_reservations WHERE permit_id=?`, permitID)
	return err
}
