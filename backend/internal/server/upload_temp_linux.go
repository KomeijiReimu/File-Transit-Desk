package server

import (
	"fmt"
	"os"

	"golang.org/x/sys/unix"
)

func uploadFileIdentity(file *os.File) string {
	var stat unix.Statx_t
	const mask = unix.STATX_INO | unix.STATX_BTIME
	if unix.Statx(int(file.Fd()), "", unix.AT_EMPTY_PATH, mask, &stat) != nil || stat.Mask&mask != mask || stat.Ino == 0 || stat.Btime.Sec == 0 {
		return ""
	}
	return fmt.Sprintf("linux:%d:%d:%d:%d:%d", stat.Dev_major, stat.Dev_minor, stat.Ino, stat.Btime.Sec, stat.Btime.Nsec)
}
