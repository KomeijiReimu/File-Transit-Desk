// Package instance prevents two runtimes from treating each other's live
// uploads as crash leftovers. Keep the lock until the last transfer drains.
package instance

import (
	"os"
	"path/filepath"

	"filetrans-backend/internal/fsutil"
)

func Acquire(database string) (*os.File, error) {
	path, err := fsutil.Canonical(database)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return nil, err
	}
	// Never unlink the sidecar. Replacing its inode would invalidate exclusion.
	f, err := os.OpenFile(path+".lock", os.O_RDWR|os.O_CREATE, 0600)
	if err != nil {
		return nil, err
	}
	if err := lock(f); err != nil {
		_ = f.Close()
		return nil, err
	}
	return f, nil
}
