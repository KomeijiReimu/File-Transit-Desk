package server

import (
	"encoding/binary"
	"os"

	"golang.org/x/sys/windows"
)

func uploadChangeStamp(file *os.File) int64 {
	// FILE_BASIC_INFO: ChangeTime is the fourth LARGE_INTEGER.
	var basic [40]byte
	if windows.GetFileInformationByHandleEx(windows.Handle(file.Fd()), windows.FileBasicInfo, &basic[0], uint32(len(basic))) != nil {
		return 0
	}
	return int64(binary.LittleEndian.Uint64(basic[24:32]))
}

func (p publishedUpload) removeIfUnchanged() bool {
	name, err := windows.UTF16PtrFromString(p.path)
	if err != nil {
		return false
	}
	// Deny writers and renames while checking the handle. Mark that handle
	// for deletion rather than resolving the name again for DeleteFile.
	h, err := windows.CreateFile(name, windows.GENERIC_READ|windows.DELETE, windows.FILE_SHARE_READ, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return false
	}
	file := os.NewFile(uintptr(h), p.path)
	if !p.unchanged(file) || !p.sameParent() || !sameUploadFile(p.path, p.info) {
		_ = file.Close()
		return false
	}
	remove := byte(1)
	err = windows.SetFileInformationByHandle(h, windows.FileDispositionInfo, &remove, 1)
	if closeErr := file.Close(); err != nil || closeErr != nil {
		return false
	}
	// Other open handles may keep a delete-pending name alive.
	_, err = os.Lstat(p.path)
	return os.IsNotExist(err)
}
