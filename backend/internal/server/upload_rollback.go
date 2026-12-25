package server

import (
	"os"
	"path/filepath"

	"github.com/gofiber/fiber/v2"
)

var errUploadRollbackUncertain = newCodedAPIError(fiber.StatusConflict, "upload_rollback_uncertain", "部分文件可能已保存，请先核对收件目录。")

// Keep metadata, not open descriptors, across parts and quota adjustment.
// A response's client-visible file names are never deletion authority.
type uploadRollback struct {
	files     []publishedUpload
	uncertain bool
}

type publishedUpload struct {
	path     string
	parent   os.FileInfo
	info     os.FileInfo
	identity string
	changed  int64
}

func uploadParentInfo(dir string) os.FileInfo {
	// ResolveForCreate supplies an absolute path. Do not use it for rollback
	// if any component is a link, even if it still leads to the same file.
	real, err := filepath.EvalSymlinks(dir)
	if err != nil || real != filepath.Clean(dir) {
		return nil
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return nil
	}
	return info
}

func (r *uploadRollback) record(tmp *uploadTemp, path string, size int64, parent, before os.FileInfo) {
	// Unix publication links the staging inode. Unlinking that name changes
	// ctime, so sample only after unlink, while the original guard still pins it.
	if !tmp.unlinkStage() {
		r.uncertain = true
	}
	info, err := tmp.guard.Stat()
	if err != nil || parent == nil || before == nil || !info.Mode().IsRegular() || !os.SameFile(tmp.info, info) ||
		info.Size() != size || !info.ModTime().Equal(before.ModTime()) || !sameUploadFile(path, info) {
		r.uncertain = true
		return
	}
	p := publishedUpload{path: path, parent: parent, info: info, identity: uploadFileIdentity(tmp.guard), changed: uploadChangeStamp(tmp.guard)}
	if p.identity == "" || p.changed == 0 || !p.sameParent() {
		// A missing birth/change stamp prevents safe rollback, not upload.
		r.uncertain = true
		return
	}
	r.files = append(r.files, p)
}

func (p publishedUpload) sameParent() bool {
	current := uploadParentInfo(filepath.Dir(p.path))
	return current != nil && os.SameFile(p.parent, current)
}

func (p publishedUpload) unchanged(file *os.File) bool {
	info, err := file.Stat()
	return err == nil && info.Mode().IsRegular() && os.SameFile(p.info, info) &&
		info.Size() == p.info.Size() && info.ModTime().Equal(p.info.ModTime()) &&
		uploadFileIdentity(file) == p.identity && uploadChangeStamp(file) == p.changed
}

func (r uploadRollback) removePublished() bool {
	confirmed := !r.uncertain
	for _, p := range r.files {
		// A missing name may mean the file was moved, not deleted. Continue
		// with the other files even if this one cannot be accounted for.
		if !p.sameParent() || !sameUploadFile(p.path, p.info) || !p.removeIfUnchanged() {
			confirmed = false
		}
	}
	return confirmed
}
