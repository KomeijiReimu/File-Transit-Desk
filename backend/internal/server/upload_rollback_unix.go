//go:build linux || darwin

package server

import (
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

func uploadChangeStamp(file *os.File) int64 {
	var stat unix.Stat_t
	if unix.Fstat(int(file.Fd()), &stat) != nil {
		return 0
	}
	return stat.Ctim.Nano()
}

func (p publishedUpload) removeIfUnchanged() bool {
	return p.removeWithUnlinkat(unix.Unlinkat)
}

func (p publishedUpload) removeWithUnlinkat(unlinkat func(int, string, int) error) bool {
	// Bind lookup and unlink to the verified directory, not a parent path
	// that another process could redirect after validation.
	parent, err := os.OpenFile(filepath.Dir(p.path), os.O_RDONLY|unix.O_NOFOLLOW|unix.O_DIRECTORY, 0)
	if err != nil {
		return false
	}
	defer parent.Close()
	if info, err := parent.Stat(); err != nil || !os.SameFile(p.parent, info) {
		return false
	}
	dirFD, name := int(parent.Fd()), filepath.Base(p.path)
	fd, err := unix.Openat(dirFD, name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return false
	}
	file := os.NewFile(uintptr(fd), p.path)
	defer file.Close()
	if !p.unchanged(file) || !p.sameParent() {
		return false
	}
	var pinned, current unix.Stat_t
	if unix.Fstat(fd, &pinned) != nil || pinned.Ctim.Nano() != p.changed {
		return false
	}
	// There is no portable conditional unlink. Check the leaf again as
	// late as possible; a local rename between these two calls can still race.
	if unix.Fstatat(dirFD, name, &current, unix.AT_SYMLINK_NOFOLLOW) == nil && current.Mode&unix.S_IFMT == unix.S_IFREG &&
		current.Dev == pinned.Dev && current.Ino == pinned.Ino && current.Ctim.Nano() == p.changed {
		return unlinkat(dirFD, name, 0) == nil
	}
	return false
}
