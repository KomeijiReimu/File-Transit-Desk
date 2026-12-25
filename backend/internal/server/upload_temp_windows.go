package server

import (
	"fmt"
	"os"

	"golang.org/x/sys/windows"
)

func uploadFileHandle(path string, access, disposition uint32) (*os.File, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	// Both the writer and the guard must permit a no-replace move.
	const share = windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE | windows.FILE_SHARE_DELETE
	h, err := windows.CreateFile(name, access, share, nil, disposition, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(h), path), nil
}

func createUploadFile(path string) (*os.File, error) {
	return uploadFileHandle(path, windows.GENERIC_READ|windows.GENERIC_WRITE, windows.CREATE_NEW)
}

func openUploadGuard(path string) (*os.File, error) {
	return uploadFileHandle(path, windows.GENERIC_READ, windows.OPEN_EXISTING)
}

func lockUploadGuard(file *os.File) bool {
	// Lock one byte outside the payload so it never interferes with writes.
	pos := windows.Overlapped{OffsetHigh: 0x7fffffff}
	return windows.LockFileEx(windows.Handle(file.Fd()), windows.LOCKFILE_EXCLUSIVE_LOCK|windows.LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &pos) == nil
}

func uploadFileIdentity(file *os.File) string {
	var info windows.ByHandleFileInformation
	if windows.GetFileInformationByHandle(windows.Handle(file.Fd()), &info) != nil || info.FileIndexHigh|info.FileIndexLow == 0 || info.CreationTime.HighDateTime|info.CreationTime.LowDateTime == 0 {
		return ""
	}
	return fmt.Sprintf("windows:%d:%d:%d:%d:%d", info.VolumeSerialNumber, info.FileIndexHigh, info.FileIndexLow, info.CreationTime.HighDateTime, info.CreationTime.LowDateTime)
}
