//go:build windows

package main

import (
	"sync"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	loadingTimer  = 2
	loadingChild  = 0x4654 // Direct child of FileTransitDeskControl, not a readiness signal.
	wmLoadingOpen = 0x8005
)

var loadingGDI = windows.NewLazySystemDLL("gdi32.dll")

type loadingWake struct {
	pending    bool
	foreground windows.HWND
}

// Only the temporary startup label publishes a tray destination. Serialize
// PostMessage with retirement, never with activation, COM or the window owner.
var loadingTray struct {
	sync.Mutex
	hwnd uintptr
	wake loadingWake
}

func wakeLoading(foreground windows.HWND) bool {
	loadingTray.Lock()
	defer loadingTray.Unlock()
	if loadingTray.hwnd == 0 {
		return false
	}
	// The message is just a wakeup. Even if posting fails, the first show
	// consumes the request instead of queuing a second ordinary reopen.
	loadingTray.wake = loadingWake{pending: true, foreground: foreground}
	winUser.NewProc("PostMessageW").Call(loadingTray.hwnd, wmLoadingOpen, 0, 0)
	return true
}

func takeLoadingWake(hwnd uintptr, retire bool) loadingWake {
	loadingTray.Lock()
	defer loadingTray.Unlock()
	if loadingTray.hwnd != hwnd {
		return loadingWake{}
	}
	wake := loadingTray.wake
	loadingTray.wake = loadingWake{}
	if retire {
		loadingTray.hwnd = 0
	}
	return wake
}

func (w loadingWake) canActivate(current, tray windows.HWND) bool {
	// TrackPopupMenu may leave our own tray owner in the foreground. Its
	// presence at click time alone is not permission to displace another app.
	return w.pending && current != 0 && (current == w.foreground || current == tray)
}

func (w loadingWake) restore(hwnd uintptr) {
	if !w.pending {
		return
	}
	if w.canActivate(windows.GetForegroundWindow(), windows.HWND(winTrayWindow.Load())) {
		activateControl(hwnd)
		return
	}
	showLoadingInBackground(hwnd)
}

func showLoadingInBackground(hwnd uintptr) {
	if iconic, _, _ := winUser.NewProc("IsIconic").Call(hwnd); iconic != 0 {
		winUser.NewProc("ShowWindow").Call(hwnd, windows.SW_SHOWNOACTIVATE)
	} else if windows.IsWindowVisible(windows.HWND(hwnd)) {
		return
	}
	// Show at HWND_BOTTOM without changing focus, size or position.
	const flags = 0x40 | 0x10 | 0x02 | 0x01 // SHOWWINDOW | NOACTIVATE | NOMOVE | NOSIZE
	winUser.NewProc("SetWindowPos").Call(hwnd, 1, 0, 0, 0, 0, flags)
}

func (v *nativeControl) createLoading() bool {
	// WS_CHILD | WS_VISIBLE | SS_CENTER | SS_CENTERIMAGE | SS_NOPREFIX.
	// Leave colors to DefWindowProc (including Windows high contrast themes).
	const style = 0x40000000 | 0x10000000 | 1 | 0x200 | 0x80
	v.loading, _, _ = winUser.NewProc("CreateWindowExW").Call(0,
		uintptr(unsafe.Pointer(windows.StringToUTF16Ptr("STATIC"))),
		uintptr(unsafe.Pointer(windows.StringToUTF16Ptr("正在打开文件传输台…"))),
		style, 0, 0, 0, 0, v.hwnd, loadingChild, 0, 0)
	if v.loading == 0 {
		return false
	}
	v.setLoadingFont()
	v.resize()
	// Creating and sizing a child can synchronously reenter the parent.
	if v.exiting || v.loading == 0 {
		return false
	}
	loadingTray.Lock()
	loadingTray.hwnd = v.hwnd
	loadingTray.Unlock()
	return true
}

func (v *nativeControl) setLoadingFont() {
	// SPI_GETICONTITLELOGFONT returns the user's system UI font at this DPI.
	var lf struct { // LOGFONTW
		metrics [5]int32
		attrs   [8]byte
		face    [32]uint16
	}
	var font uintptr
	if spi := winUser.NewProc("SystemParametersInfoForDpi"); spi.Find() == nil {
		if ok, _, _ := spi.Call(0x001f, unsafe.Sizeof(lf), uintptr(unsafe.Pointer(&lf)), 0, uintptr(v.dpi)); ok != 0 {
			font, _, _ = loadingGDI.NewProc("CreateFontIndirectW").Call(uintptr(unsafe.Pointer(&lf)))
		}
	}
	old := v.loadingFont
	v.loadingFont = font
	if font == 0 {
		font, _, _ = loadingGDI.NewProc("GetStockObject").Call(17) // DEFAULT_GUI_FONT, borrowed
	}
	winUser.NewProc("SendMessageW").Call(v.loading, 0x30, font, 1) // WM_SETFONT
	if old != 0 {
		loadingGDI.NewProc("DeleteObject").Call(old)
	}
}

func (v *nativeControl) dismissLoading() loadingWake {
	if v.loading != 0 {
		winUser.NewProc("DestroyWindow").Call(v.loading)
		v.loading = 0
	}
	if v.loadingFont != 0 {
		loadingGDI.NewProc("DeleteObject").Call(v.loadingFont)
		v.loadingFont = 0
	}
	return takeLoadingWake(v.hwnd, true)
}
