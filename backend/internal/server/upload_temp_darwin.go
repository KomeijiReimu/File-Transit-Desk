package server

import (
	"fmt"
	"os"

	"golang.org/x/sys/unix"
)

func uploadFileIdentity(file *os.File) string {
	var stat unix.Stat_t
	if unix.Fstat(int(file.Fd()), &stat) != nil || stat.Btim.Sec == 0 {
		return ""
	}
	return fmt.Sprintf("darwin:%d:%d:%d:%d", stat.Dev, stat.Ino, stat.Btim.Sec, stat.Btim.Nsec)
}
