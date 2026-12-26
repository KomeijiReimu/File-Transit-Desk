//go:build windows

package main

import (
	"path/filepath"
	"strings"

	"filetrans-backend/internal/fsutil"
	"golang.org/x/sys/windows"
)

func localDropPath(path string) bool {
	// Accept only literal drive paths. No UNC, device namespace, streams,
	// root, reserved names or Win32 component normalization.
	if len(path) <= 3 || len(path) > 4096 || !fsutil.ValidResourcePathText(path) ||
		!((path[0] >= 'a' && path[0] <= 'z') || (path[0] >= 'A' && path[0] <= 'Z')) ||
		path[1:3] != `:\` || strings.ContainsAny(path[3:], `/:*?"<>|`) ||
		!filepath.IsLocal(path[3:]) || filepath.Clean(path) != path {
		return false
	}
	for _, component := range strings.Split(path[3:], `\`) {
		if strings.HasSuffix(component, ".") || !fsutil.ValidResourcePathText(component) {
			return false
		}
	}
	return true
}

func inspectDroppedFolder(path string) (folderIdentity, func(), bool) {
	if !localDropPath(path) {
		return folderIdentity{}, nil, false
	}
	// Check the DOS mapping before touching the drive. In particular, do
	// not traverse network mappings or SUBST aliases to unchecked parents.
	var device [512]uint16
	if _, err := windows.QueryDosDevice(windows.StringToUTF16Ptr(path[:2]), &device[0], uint32(len(device))); err != nil ||
		!strings.HasPrefix(windows.UTF16ToString(device[:]), `\Device\HarddiskVolume`) {
		return folderIdentity{}, nil, false
	}
	switch windows.GetDriveType(windows.StringToUTF16Ptr(path[:3])) {
	case windows.DRIVE_FIXED, windows.DRIVE_REMOVABLE:
	default:
		return folderIdentity{}, nil, false
	}
	var handles []windows.Handle
	release := func() {
		for _, h := range handles {
			windows.CloseHandle(h)
		}
	}
	// Open from root to leaf without following reparse points. Include
	// traversal access (metadata-only opens don't participate in share
	// checks) and deny FILE_SHARE_DELETE until Apply returns.
	var info windows.ByHandleFileInformation
	for i := 3; i <= len(path); i++ {
		if i != 3 && i != len(path) && path[i] != '\\' {
			continue
		}
		h, err := windows.CreateFile(windows.StringToUTF16Ptr(path[:i]), windows.FILE_READ_ATTRIBUTES|windows.FILE_TRAVERSE,
			windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil, windows.OPEN_EXISTING,
			windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
		if err != nil {
			release()
			return folderIdentity{}, nil, false
		}
		handles = append(handles, h)
		if windows.GetFileInformationByHandle(h, &info) != nil ||
			info.FileAttributes&(windows.FILE_ATTRIBUTE_REPARSE_POINT|windows.FILE_ATTRIBUTE_DIRECTORY) != windows.FILE_ATTRIBUTE_DIRECTORY {
			release()
			return folderIdentity{}, nil, false
		}
	}
	id := folderIdentity{volume: info.VolumeSerialNumber, index: uint64(info.FileIndexHigh)<<32 | uint64(info.FileIndexLow),
		created: uint64(info.CreationTime.HighDateTime)<<32 | uint64(info.CreationTime.LowDateTime)}
	if id.index == 0 || id.created == 0 {
		release()
		return folderIdentity{}, nil, false
	}
	return id, release, true
}
