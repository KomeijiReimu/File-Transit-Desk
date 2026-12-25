package server

import (
	"errors"
	"os"

	"golang.org/x/sys/unix"
)

// Android app storage can allow a same-directory move but deny hard links.
// Never fall back to an ordinary rename: it can overwrite another upload.
func promoteUploadNoReplace(stagingPath, destinationPath string) (bool, error) {
	err := unix.Renameat2(unix.AT_FDCWD, stagingPath, unix.AT_FDCWD, destinationPath, unix.RENAME_NOREPLACE)
	if errors.Is(err, unix.ENOSYS) || errors.Is(err, unix.EINVAL) || errors.Is(err, unix.EOPNOTSUPP) {
		err = os.Link(stagingPath, destinationPath)
	}
	if errors.Is(err, os.ErrExist) {
		return false, nil
	}
	return err == nil, err
}
