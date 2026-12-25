//go:build linux || darwin

package server

import (
	"os"

	"golang.org/x/sys/unix"
)

func lockUploadGuard(file *os.File) bool {
	return unix.Flock(int(file.Fd()), unix.LOCK_EX|unix.LOCK_NB) == nil
}
