package store

import (
	"crypto/rand"
	"errors"
)

// UploadTempKey identifies one persistent installation. A transient store
// cannot vouch for files left by any previous process.
func (s *Store) UploadTempKey() ([]byte, error) {
	var file string
	if err := s.DB.QueryRow(`SELECT file FROM pragma_database_list WHERE name='main'`).Scan(&file); err != nil || file == "" {
		return nil, err
	}
	if _, err := s.DB.Exec(`CREATE TABLE IF NOT EXISTS upload_temp_key (
		slot INTEGER PRIMARY KEY CHECK(slot=1), secret BLOB NOT NULL CHECK(length(secret)=32))`); err != nil {
		return nil, err
	}
	var seed [32]byte
	if _, err := rand.Read(seed[:]); err != nil {
		return nil, err
	}
	if _, err := s.DB.Exec(`INSERT OR IGNORE INTO upload_temp_key(slot,secret) VALUES(1,?)`, seed[:]); err != nil {
		return nil, err
	}
	var key []byte
	if err := s.DB.QueryRow(`SELECT secret FROM upload_temp_key WHERE slot=1`).Scan(&key); err != nil {
		return nil, err
	}
	if len(key) != len(seed) {
		return nil, errors.New("invalid upload temporary file key")
	}
	return key, nil
}
