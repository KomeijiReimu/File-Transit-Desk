//go:build windows

package main

import (
	"context"
	"errors"
	"fmt"
	"runtime"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Only the IFileDialog prefix of IFileOpenDialog and IShellItem are needed.
// Offsets include the three IUnknown slots and, for IFileDialog, IModalWindow.
type winFileDialog struct{ vtbl *[27]uintptr }
type winShellItem struct{ vtbl *[8]uintptr }

const (
	comRelease         = 2
	dialogShow         = 3
	dialogSetOptions   = 9
	dialogSetTitle     = 17
	dialogGetResult    = 20
	dialogClose        = 23
	itemGetDisplayName = 5
	hrCancelled        = 0x800704c7 // HRESULT_FROM_WIN32(ERROR_CANCELLED)
)

func pickerError(operation string, hr uintptr) error {
	return fmt.Errorf("%s失败（HRESULT 0x%08X）。", operation, uint32(hr))
}

func pickNative(ctx context.Context, kind string) (string, error) {
	const (
		fosNoChangeDir     = 0x8
		fosPickFolders     = 0x20
		fosForceFileSystem = 0x40
		fosPathMustExist   = 0x800
		fosFileMustExist   = 0x1000
		fosDontAddToRecent = 0x02000000
	)
	options := uintptr(fosNoChangeDir | fosForceFileSystem | fosPathMustExist | fosDontAddToRecent)
	var title string
	switch kind {
	case "file":
		options |= fosFileMustExist
		title = "选择文件"
	case "directory":
		options |= fosPickFolders
		title = "选择文件夹"
	default:
		return "", errors.New("请选择文件或文件夹。")
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}

	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	// S_FALSE also counts as a successful initialization and needs balancing.
	if err := windows.CoInitializeEx(0, windows.COINIT_APARTMENTTHREADED); err != nil && !errors.Is(err, syscall.Errno(1)) {
		return "", err
	}
	defer windows.CoUninitialize()
	clsid, err := windows.GUIDFromString("{DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7}")
	if err != nil {
		return "", err
	}
	iid, err := windows.GUIDFromString("{D57C7288-D4AD-4768-BE02-9D969532D960}")
	if err != nil {
		return "", err
	}
	const clsctxInprocServer = 1
	var dialog *winFileDialog
	hr, _, _ := windows.NewLazySystemDLL("ole32.dll").NewProc("CoCreateInstance").Call(
		uintptr(unsafe.Pointer(&clsid)), 0, clsctxInprocServer, uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&dialog)))
	if int32(hr) < 0 {
		return "", pickerError("创建选择窗口", hr)
	}
	defer syscall.SyscallN(dialog.vtbl[comRelease], uintptr(unsafe.Pointer(dialog)))
	hr, _, _ = syscall.SyscallN(dialog.vtbl[dialogSetOptions], uintptr(unsafe.Pointer(dialog)), options)
	if int32(hr) < 0 {
		return "", pickerError("设置选择类型", hr)
	}
	hr, _, _ = syscall.SyscallN(dialog.vtbl[dialogSetTitle], uintptr(unsafe.Pointer(dialog)), uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(title))))
	if int32(hr) < 0 {
		return "", pickerError("设置窗口标题", hr)
	}

	// The modal loop dispatches the owner's timer on this same STA. Never call
	// IFileDialog.Close from an HTTP cancellation goroutine or another apartment.
	const wsExTopmostToolWindow = 0x8 | 0x80
	const wmTimer, wmClose = 0x113, 0x10
	owner, err := newWinOwner(wsExTopmostToolWindow, func(hwnd uintptr, msg uint32, w, l uintptr) uintptr {
		if msg == wmClose || (msg == wmTimer && w == 1 && ctx.Err() != nil) {
			syscall.SyscallN(dialog.vtbl[dialogClose], uintptr(unsafe.Pointer(dialog)), hrCancelled)
			return 0
		}
		r, _, _ := winDefaultProc.Call(hwnd, uintptr(msg), w, l)
		return r
	})
	if err != nil {
		return "", err
	}
	defer destroyWinOwner(owner)
	if ctx.Done() != nil {
		if timer, _, err := winUser.NewProc("SetTimer").Call(owner, 1, 200, 0); timer == 0 {
			return "", err
		}
		defer winUser.NewProc("KillTimer").Call(owner, 1)
	}
	winUser.NewProc("ShowWindow").Call(owner, windows.SW_SHOW)
	winUser.NewProc("SetForegroundWindow").Call(owner)
	hr, _, _ = syscall.SyscallN(dialog.vtbl[dialogShow], uintptr(unsafe.Pointer(dialog)), owner)
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if uint32(hr) == hrCancelled {
		return "", nil
	}
	if int32(hr) < 0 {
		return "", pickerError("打开选择窗口", hr)
	}
	var item *winShellItem
	hr, _, _ = syscall.SyscallN(dialog.vtbl[dialogGetResult], uintptr(unsafe.Pointer(dialog)), uintptr(unsafe.Pointer(&item)))
	if int32(hr) < 0 {
		return "", pickerError("获取选择结果", hr)
	}
	defer syscall.SyscallN(item.vtbl[comRelease], uintptr(unsafe.Pointer(item)))
	// SIGDN_FILESYSPATH returns an allocated UTF-16 string, not a MAX_PATH buffer.
	const sigdnFileSysPath = 0x80058000
	var path *uint16
	hr, _, _ = syscall.SyscallN(item.vtbl[itemGetDisplayName], uintptr(unsafe.Pointer(item)), sigdnFileSysPath, uintptr(unsafe.Pointer(&path)))
	if int32(hr) < 0 {
		return "", pickerError("读取所选路径", hr)
	}
	defer windows.CoTaskMemFree(unsafe.Pointer(path))
	return windows.UTF16PtrToString(path), nil
}
