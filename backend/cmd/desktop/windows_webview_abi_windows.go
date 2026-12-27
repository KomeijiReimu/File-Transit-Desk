//go:build windows

package main

import (
	"runtime"
	"syscall"
	"unsafe"

	"github.com/wailsapp/go-webview2/pkg/combridge"
	"golang.org/x/sys/windows"
)

// Only the base Win32 WebView2 interfaces used by the control window. Importing
// the generated package registers unrelated, ABI-invalid Go string callbacks
// at program startup, before even the CLI can run. Method order, event IIDs
// and signatures are from Microsoft's WebView2 SDK 1.0.2739.15 IDL:
// https://github.com/wailsapp/go-webview2/blob/v1.0.23/scripts/WebView2.1.0.2739.15.idl
// Slot numbers below include IUnknown (0..2). Unused methods are padding.
type webEnvironment struct{ vtbl *webEnvironmentVtbl }
type webEnvironmentVtbl struct {
	combridge.IUnknownVtbl
	createController uintptr // 3
}

type webController struct{ vtbl *webControllerVtbl }
type webControllerVtbl struct {
	combridge.IUnknownVtbl
	_                               uintptr
	putVisible                      uintptr // 4
	_                               uintptr
	putBounds                       uintptr // 6
	_                               [5]uintptr
	moveFocus                       uintptr // 12
	_                               [10]uintptr
	positionChanged, close, getView uintptr // 23..25
}

// ICoreWebView2Controller4 adds these accessors after Controller2 and 3.
type webController4Vtbl struct {
	webControllerVtbl
	_                    [10]uintptr // 26..35
	getAllowExternalDrop uintptr     // 36
	putAllowExternalDrop uintptr     // 37
}

type webView struct{ vtbl *webViewVtbl }
type webViewVtbl struct {
	combridge.IUnknownVtbl
	getSettings                uintptr // 3
	getSource                  uintptr // 4
	navigate                   uintptr // 5
	_                          uintptr
	addNavigationStarting      uintptr // 7
	_                          [3]uintptr
	addSourceChanged           uintptr // 11
	_                          [3]uintptr
	addNavigationCompleted     uintptr // 15
	_                          uintptr
	addFrameNavigationStarting uintptr // 17
	_                          [7]uintptr
	addProcessFailed           uintptr // 25
	_                          [8]uintptr
	addMessageReceived         uintptr // 34
	_                          [9]uintptr
	addNewWindowRequested      uintptr // 44
}

type webSettings struct{ vtbl *webSettingsVtbl }
type webSettingsVtbl struct {
	combridge.IUnknownVtbl
	_               [3]uintptr
	putWebMessage   uintptr // 6
	_               [3]uintptr
	putStatusBar    uintptr // 10
	_               uintptr
	putDevTools     uintptr // 12
	_               uintptr
	putContextMenus uintptr // 14
	_               uintptr
	putHostObjects  uintptr // 16
}

type webStartingArgs struct{ vtbl *webStartingVtbl }
type webStartingVtbl struct {
	combridge.IUnknownVtbl
	getURI          uintptr // 3
	_               [4]uintptr
	putCancel       uintptr // 8
	getNavigationID uintptr // 9
}

type webPopupArgs struct{ vtbl *webPopupVtbl }
type webPopupVtbl struct {
	combridge.IUnknownVtbl
	getURI                     uintptr // 3
	putNewWindow, getNewWindow uintptr // 4..5
	// Unlike Cancel, the setter comes first. Calling slot 7 with TRUE makes
	// the runtime write a BOOL through address 1 instead of handling the popup.
	putHandled, getHandled uintptr // 6..7
	getUserInitiated       uintptr // 8
}

type webCompletedArgs struct{ vtbl *webCompletedVtbl }
type webCompletedVtbl struct {
	combridge.IUnknownVtbl
	getSuccess, getErrorStatus uintptr // 3..4
	getNavigationID            uintptr // 5
}

type webFailedArgs struct{ vtbl *webFailedVtbl }
type webFailedVtbl struct {
	combridge.IUnknownVtbl
	getFailedKind uintptr // 3
}

const (
	webBrowserExited     = 0
	webRendererExited    = 1
	webOperationCanceled = 14
)

func (c *webController) getView() *webView {
	var view *webView
	hr, _, _ := syscall.SyscallN(c.vtbl.getView, uintptr(unsafe.Pointer(c)), uintptr(unsafe.Pointer(&view)))
	if int32(hr) < 0 {
		return nil
	}
	return view
}

func (c *webController) enableExternalDrop() bool {
	// Older windowed controllers have no switch; keep their default behavior.
	c4 := webQuery(combridge.IUnknownFromPointer(unsafe.Pointer(c)), "{97D418D5-A426-4E49-A151-E1A10F327D9E}")
	if c4 == nil {
		return true
	}
	defer c4.Release()
	t := *(**webController4Vtbl)(unsafe.Pointer(c4))
	hr, _, _ := syscall.SyscallN(t.putAllowExternalDrop, uintptr(unsafe.Pointer(c4)), 1)
	enabled, ok := webInt32(unsafe.Pointer(c4), t.getAllowExternalDrop)
	return int32(hr) >= 0 && ok && enabled != 0
}

func (c *webController) setBounds(rect windows.Rect) {
	// put_Bounds takes RECT by value. Win64 x64 passes a 16-byte struct
	// indirectly, ARM64 uses two registers, and x86 uses four stack words.
	switch runtime.GOARCH {
	case "386":
		syscall.SyscallN(c.vtbl.putBounds, uintptr(unsafe.Pointer(c)), uintptr(rect.Left), uintptr(rect.Top), uintptr(rect.Right), uintptr(rect.Bottom))
	case "arm64":
		pair := func(lo, hi int32) uintptr { return uintptr(uint64(uint32(lo)) | uint64(uint32(hi))<<32) }
		syscall.SyscallN(c.vtbl.putBounds, uintptr(unsafe.Pointer(c)), pair(rect.Left, rect.Top), pair(rect.Right, rect.Bottom))
	default:
		syscall.SyscallN(c.vtbl.putBounds, uintptr(unsafe.Pointer(c)), uintptr(unsafe.Pointer(&rect)))
	}
}

func (w *webView) navigate(target string) error {
	uri, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return errControlWindow
	}
	hr, _, _ := syscall.SyscallN(w.vtbl.navigate, uintptr(unsafe.Pointer(w)), uintptr(unsafe.Pointer(uri)))
	if int32(hr) < 0 {
		return errControlWindow
	}
	return nil
}

func (w *webView) restrictSettings() bool {
	var settings *webSettings
	hr, _, _ := syscall.SyscallN(w.vtbl.getSettings, uintptr(unsafe.Pointer(w)), uintptr(unsafe.Pointer(&settings)))
	if int32(hr) < 0 || settings == nil {
		return false
	}
	s := settings.vtbl
	defer s.Release(unsafe.Pointer(settings))
	for _, disable := range []uintptr{s.putDevTools, s.putStatusBar, s.putContextMenus, s.putHostObjects, s.putWebMessage} {
		if hr, _, _ := syscall.SyscallN(disable, uintptr(unsafe.Pointer(settings)), 0); int32(hr) < 0 {
			return false
		}
	}
	return true
}

// Both BOOL and the WebView2 status enums are 32-bit out parameters.
func webInt32(this unsafe.Pointer, getter uintptr) (int32, bool) {
	var value int32
	hr, _, _ := syscall.SyscallN(getter, uintptr(this), uintptr(unsafe.Pointer(&value)))
	return value, int32(hr) >= 0
}

func webURI(this unsafe.Pointer, getter uintptr) string {
	var ptr *uint16
	hr, _, _ := syscall.SyscallN(getter, uintptr(this), uintptr(unsafe.Pointer(&ptr)))
	if ptr == nil {
		return ""
	}
	defer windows.CoTaskMemFree(unsafe.Pointer(ptr))
	if int32(hr) < 0 {
		return ""
	}
	return windows.UTF16PtrToString(ptr)
}
