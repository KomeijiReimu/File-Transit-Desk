//go:build windows

package main

import (
	"runtime"
	"strings"
	"sync"
	"syscall"
	"unsafe"

	"github.com/wailsapp/go-webview2/webviewloader"
	"golang.org/x/sys/windows"
)

const wmControlRequest = 0x8004

var winOLE = windows.NewLazySystemDLL("ole32.dll")

// Only windows_smoke builds supply additional arguments. In particular, do
// not read environment variables or accept CLI flags that expose debugging.
var controlWebViewArgs string

var registerControlClass = sync.OnceValues(func() (*winClass, error) {
	owner, err := registerWinClass()
	if err != nil {
		return nil, err
	}
	c := *owner
	c.name = windows.StringToUTF16Ptr("FileTransitDeskControl")
	c.background = 6 // COLOR_WINDOW + 1
	c.cursor, _, _ = winUser.NewProc("LoadCursorW").Call(0, 32512)
	if atom, _, err := winUser.NewProc("RegisterClassW").Call(uintptr(unsafe.Pointer(&c))); atom == 0 {
		return nil, err
	}
	return &c, nil
})

type windowRequest struct {
	target string
	result chan error
}

type nativeControl struct {
	ready, done chan struct{}
	requests    chan windowRequest
	hwnd        uintptr // immutable after ready
	// Below this line access is confined to the window's STA.
	exiting, destroyed   bool
	controller           *webController
	view                 *webView
	document             string // never retain the fragment
	desk                 *control
	navigationID         uint64
	dropPage             *dropDocument
	dpi                  int32
	loading, loadingFont uintptr
	launchForeground     windows.HWND
}

func startWebView(dir string, desk *control) *nativeControl {
	v := &nativeControl{desk: desk, ready: make(chan struct{}), done: make(chan struct{}), requests: make(chan windowRequest, 1)}
	go v.run(dir)
	select {
	case <-v.ready:
		return v
	case <-v.done:
		return nil
	}
}

func (v *nativeControl) alive() bool {
	select {
	case <-v.done:
		return false
	default:
		return windows.IsWindow(windows.HWND(v.hwnd))
	}
}

// A window message only wakes the STA; no credentials or Go pointers cross
// the Win32 queue. Only the serialized owner can enqueue a real request.
func (v *nativeControl) send(req windowRequest) error {
	select {
	case <-v.done:
		return errControlWindow
	case v.requests <- req:
	}
	if ok, _, _ := winUser.NewProc("PostMessageW").Call(v.hwnd, wmControlRequest, 0, 0); ok == 0 {
		// A full posted-message queue must not leave a pending request blocking
		// the next stop. A sent message bypasses that quota on our own STA.
		if _, owned := winHandlers.Load(v.hwnd); !owned {
			return errControlWindow
		}
		winUser.NewProc("SendMessageW").Call(v.hwnd, wmControlRequest, 0, 0)
	}
	select {
	case <-v.done:
		return errControlWindow
	case err := <-req.result:
		return err
	}
}

func (v *nativeControl) present(target string) error {
	return v.send(windowRequest{target, make(chan error, 1)})
}

func (v *nativeControl) stop() {
	if v.alive() {
		_ = v.send(windowRequest{})
	}
	<-v.done
}

func (v *nativeControl) run(dir string) {
	defer close(v.done)
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	v.launchForeground = windows.GetForegroundWindow()
	// Explorer uses OLE drag-and-drop. CoInitializeEx alone creates an STA
	// but does not enable RegisterDragDrop for the windowed WebView2 child.
	if hr, _, _ := winOLE.NewProc("OleInitialize").Call(0); int32(hr) < 0 {
		return
	}
	defer winOLE.NewProc("OleUninitialize").Call()
	setContext := winUser.NewProc("SetThreadDpiAwarenessContext")
	if setContext.Find() == nil {
		if old, _, _ := setContext.Call(^uintptr(3)); old != 0 { // PER_MONITOR_AWARE_V2
			defer setContext.Call(old)
		}
	}
	c, err := registerControlClass()
	if err != nil {
		return
	}
	small, freeSmall := loadTrayIcon()
	defer freeSmall()
	large, freeLarge := loadControlIcon(true)
	defer freeLarge()
	const overlapped = 0x00cf0000 | 0x02000000 // WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN
	v.hwnd, _, _ = winUser.NewProc("CreateWindowExW").Call(0, uintptr(unsafe.Pointer(c.name)),
		uintptr(unsafe.Pointer(windows.StringToUTF16Ptr("文件传输台"))), overlapped, 0, 0, 0, 0, 0, 0, uintptr(c.instance), 0)
	if v.hwnd == 0 {
		return
	}
	winHandlers.Store(v.hwnd, winHandler(v.handle))
	defer func() {
		if !v.destroyed {
			destroyWinOwner(v.hwnd)
		}
	}()
	defer v.release()
	defer v.dismissLoading()
	winUser.NewProc("SendMessageW").Call(v.hwnd, 0x80, 0, small) // WM_SETICON
	winUser.NewProc("SendMessageW").Call(v.hwnd, 0x80, 1, large)
	v.dpi = 96
	if get := winUser.NewProc("GetDpiForWindow"); get.Find() == nil {
		if dpi, _, _ := get.Call(v.hwnd); dpi != 0 {
			v.dpi = int32(dpi)
		}
	}
	area := workArea(v.hwnd)
	w, h := min(v.scale(1080), area.Right-area.Left), min(v.scale(760), area.Bottom-area.Top)
	winUser.NewProc("MoveWindow").Call(v.hwnd, uintptr((area.Left+area.Right-w)/2), uintptr((area.Top+area.Bottom-h)/2), uintptr(w), uintptr(h), 0)
	// Bound asynchronous environment/controller creation, including a broken
	// runtime installation, without pumping messages on any other goroutine.
	if timer, _, _ := winUser.NewProc("SetTimer").Call(v.hwnd, 1, 15000, 0); timer == 0 {
		return
	}
	// Feedback is optional. Never delay creation or change the failure deadline.
	winUser.NewProc("SetTimer").Call(v.hwnd, loadingTimer, 700, 0)
	registerWebViewEvents()
	if err := webviewloader.CreateCoreWebView2EnvironmentWithOptions(v, webviewloader.WithUserDataFolder(dir),
		webviewloader.WithAdditionalBrowserArguments(controlWebViewArgs)); err != nil {
		return
	}
	get, translate, dispatch := winUser.NewProc("GetMessageW"), winUser.NewProc("TranslateMessage"), winUser.NewProc("DispatchMessageW")
	var msg winMessage
	for !v.exiting {
		if n, _, _ := get.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0); int32(n) <= 0 {
			return
		}
		translate.Call(uintptr(unsafe.Pointer(&msg)))
		dispatch.Call(uintptr(unsafe.Pointer(&msg)))
	}
}

func (v *nativeControl) exit() {
	v.endDropDocument()
	takeLoadingWake(v.hwnd, true)
	if !v.exiting && !v.destroyed {
		// A COM callback can execute inside GetMessage rather than DispatchMessage.
		winUser.NewProc("PostMessageW").Call(v.hwnd, 0, 0, 0)
	}
	v.exiting = true
}

func (v *nativeControl) failed() {
	if !v.exiting && v.document != "" {
		// Navigate returns before the document is loaded. Report asynchronous
		// failures outside the WebView2 event to avoid a nested message loop.
		go controlWindowFailure()
	}
	v.exit()
}

func (v *nativeControl) scale(dip int32) int32 { return (dip*v.dpi + 48) / 96 }

func workArea(hwnd uintptr) windows.Rect {
	var info struct {
		size          uint32
		monitor, work windows.Rect
		flags         uint32
	}
	info.size = uint32(unsafe.Sizeof(info))
	monitor, _, _ := winUser.NewProc("MonitorFromWindow").Call(hwnd, 2)
	if ok, _, _ := winUser.NewProc("GetMonitorInfoW").Call(monitor, uintptr(unsafe.Pointer(&info))); ok != 0 {
		return info.work
	}
	return windows.Rect{Right: 1080, Bottom: 760}
}

func (v *nativeControl) resize() {
	var rect windows.Rect
	winUser.NewProc("GetClientRect").Call(v.hwnd, uintptr(unsafe.Pointer(&rect)))
	if v.loading != 0 {
		winUser.NewProc("MoveWindow").Call(v.loading, 0, 0, uintptr(rect.Right), uintptr(rect.Bottom), 1)
	}
	if v.controller != nil {
		v.controller.setBounds(rect)
	}
}

func (v *nativeControl) visible(show uintptr) {
	if v.controller != nil && (show == 0 || v.loading == 0) {
		syscall.SyscallN(v.controller.vtbl.putVisible, uintptr(unsafe.Pointer(v.controller)), show)
	}
}

func (v *nativeControl) focusView() {
	if v.controller != nil && v.loading == 0 {
		syscall.SyscallN(v.controller.vtbl.moveFocus, uintptr(unsafe.Pointer(v.controller)), 0)
	}
}

func (v *nativeControl) show(target string) error {
	if v.exiting || v.view == nil {
		return errControlWindow
	}
	if target != "" {
		v.endDropDocument()
		document, _, _ := strings.Cut(target, "#")
		v.document = strings.Clone(document)
		if err := v.view.navigate(target); err != nil {
			return err
		}
	}
	if v.loading != 0 {
		// A tray click can race Navigate or child destruction. Honor it once,
		// unless a newer close/minimize has already withdrawn the request.
		v.dismissLoading().restore(v.hwnd)
		iconic, _, _ := winUser.NewProc("IsIconic").Call(v.hwnd)
		if iconic == 0 && windows.IsWindowVisible(windows.HWND(v.hwnd)) {
			v.visible(1)
			if windows.GetForegroundWindow() == windows.HWND(v.hwnd) {
				v.focusView()
			}
		}
		return nil
	}
	v.visible(1)
	activateControl(v.hwnd)
	return nil
}

func (v *nativeControl) handle(hwnd uintptr, msg uint32, w, l uintptr) uintptr {
	switch msg {
	case wmLoadingOpen:
		if !v.exiting && v.loading != 0 {
			takeLoadingWake(hwnd, false).restore(hwnd)
		}
	case wmControlRequest:
		select {
		case req := <-v.requests:
			if req.result == nil {
				v.exit()
			} else {
				req.result <- v.show(req.target)
			}
		default:
		}
	case 0x113: // WM_TIMER
		if w == 1 && v.controller == nil {
			v.exit()
		} else if w == loadingTimer && !v.exiting && v.controller == nil && v.loading == 0 {
			winUser.NewProc("KillTimer").Call(hwnd, loadingTimer)
			if v.createLoading() {
				if windows.GetForegroundWindow() == v.launchForeground {
					activateControl(hwnd)
				} else {
					showLoadingInBackground(hwnd)
				}
			}
		}
	case 0x10: // WM_CLOSE: preserve the live document and its sessionStorage.
		takeLoadingWake(hwnd, false)
		winUser.NewProc("ShowWindow").Call(hwnd, windows.SW_HIDE)
		v.visible(0)
	case 0x02: // WM_DESTROY
		v.destroyed = true
		v.loading = 0 // Windows destroys the children; the STA still owns the font.
		winHandlers.Delete(hwnd)
		v.exit()
	case 0x24: // WM_GETMINMAXINFO
		if l != 0 {
			area := workArea(hwnd)
			points := (*[5]winPoint)(unsafe.Pointer(l))
			points[3] = winPoint{min(v.scale(760), area.Right-area.Left), min(v.scale(540), area.Bottom-area.Top)}
		}
	case 0x2e0: // WM_DPICHANGED
		if l != 0 && w&0xffff != 0 {
			v.dpi = int32(w & 0xffff)
			if v.loading != 0 {
				v.setLoadingFont()
			}
			r := (*windows.Rect)(unsafe.Pointer(l))
			winUser.NewProc("MoveWindow").Call(hwnd, uintptr(r.Left), uintptr(r.Top), uintptr(r.Right-r.Left), uintptr(r.Bottom-r.Top), 1)
		}
	case 0x05: // WM_SIZE
		if w == 1 {
			takeLoadingWake(hwnd, false)
			v.visible(0)
		} else if v.controller != nil || v.loading != 0 {
			v.resize()
			v.visible(1)
		}
	case 0x03: // WM_MOVE
		if v.controller != nil {
			syscall.SyscallN(v.controller.vtbl.positionChanged, uintptr(unsafe.Pointer(v.controller)))
		}
	case 0x07: // WM_SETFOCUS
		v.focusView()
	default:
		r, _, _ := winDefaultProc.Call(hwnd, uintptr(msg), w, l)
		return r
	}
	return 0
}
