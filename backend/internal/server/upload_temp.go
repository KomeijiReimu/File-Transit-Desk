package server

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// guard pins the inode/file ID even after the writer closes and during the
// commit hook. A second server using this database must also respect its lock.
type uploadTemp struct {
	*os.File
	path  string
	guard *os.File
	info  os.FileInfo
}

func sameUploadFile(path string, expected os.FileInfo) bool {
	info, err := os.Lstat(path)
	return err == nil && info.Mode().IsRegular() && os.SameFile(info, expected)
}

func (tmp *uploadTemp) discard() {
	_ = tmp.Close()
	tmp.unlinkStage()
	_ = tmp.guard.Close()
}

func (tmp *uploadTemp) unlinkStage() bool {
	path := tmp.path
	tmp.path = ""
	if path == "" {
		return true
	}
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		// A no-replace move consumed the staging name.
		return true
	}
	return err == nil && info.Mode().IsRegular() && os.SameFile(info, tmp.info) && os.Remove(path) == nil
}

const uploadTempPrefix = ".upload-v1-"

// Bind the tag to a random nonce, location and immutable file identity, not
// contents (which change throughout the transfer). No per-upload DB writes.
func (s *Server) uploadTempName(file *os.File, dir, nonce string) string {
	if len(s.uploadTempKey) != 32 {
		return ""
	}
	identity := uploadFileIdentity(file)
	if identity == "" {
		return ""
	}
	mac := hmac.New(sha256.New, s.uploadTempKey)
	mac.Write([]byte(identity + "\x00" + filepath.Clean(dir) + "\x00" + nonce))
	return uploadTempPrefix + nonce + "-" + hex.EncodeToString(mac.Sum(nil)[:16]) + ".tmp"
}

func (s *Server) createUploadTemp(dir string) (*uploadTemp, error) {
	var random [16]byte
	if _, err := rand.Read(random[:]); err != nil {
		return nil, err
	}
	nonce := hex.EncodeToString(random[:])
	path := filepath.Join(dir, ".upload-"+nonce+".tmp")
	file, err := createUploadFile(path)
	if err != nil {
		return nil, err
	}
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return nil, err
	}
	guard, err := openUploadGuard(path)
	if err != nil {
		if sameUploadFile(path, info) {
			_ = os.Remove(path)
		}
		_ = file.Close()
		return nil, err
	}
	tmp := &uploadTemp{File: file, path: path, guard: guard, info: info}
	guardInfo, err := guard.Stat()
	if err != nil || !os.SameFile(guardInfo, info) || !sameUploadFile(path, info) {
		tmp.discard()
		return nil, errors.New("upload staging file changed")
	}
	// Unsupported identities/locks and transient stores only get synchronous
	// handle-checked cleanup. Never sign a path that cannot be verified later.
	name := s.uploadTempName(guard, dir, nonce)
	if name == "" || !lockUploadGuard(guard) {
		return tmp, nil
	}
	signed := filepath.Join(dir, name)
	ok, err := promoteUploadNoReplace(path, signed)
	if err != nil || !ok {
		tmp.discard()
		if err == nil {
			err = os.ErrExist
		}
		return nil, err
	}
	// A hard link leaves the old name behind; a no-replace move does not.
	if sameUploadFile(path, info) {
		if err := os.Remove(path); err != nil {
			tmp.path = signed
			tmp.discard()
			return nil, err
		}
	}
	tmp.path = signed
	if !sameUploadFile(signed, info) {
		tmp.discard()
		return nil, errors.New("upload staging file changed")
	}
	return tmp, nil
}

func (s *Server) removeStaleUploadTemp(path string, expected os.FileInfo, cutoff time.Time) bool {
	name := filepath.Base(path)
	rest, ok := strings.CutPrefix(name, uploadTempPrefix)
	if !ok || len(rest) != 32+1+32+len(".tmp") || rest[32] != '-' {
		return false
	}
	guard, err := openUploadGuard(path)
	if err != nil {
		return false
	}
	defer guard.Close()
	if !lockUploadGuard(guard) {
		return false
	}
	info, err := guard.Stat()
	if err != nil || !info.Mode().IsRegular() || info.ModTime().After(cutoff) || !os.SameFile(expected, info) {
		return false
	}
	want := s.uploadTempName(guard, filepath.Dir(path), rest[:32])
	return hmac.Equal([]byte(want), []byte(name)) && sameUploadFile(path, info) && os.Remove(path) == nil
}
