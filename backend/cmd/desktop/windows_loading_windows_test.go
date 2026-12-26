//go:build windows

package main

import (
	"runtime"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

func TestWindowsControlLoadingHandoff(t *testing.T) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	v := &nativeControl{dpi: 96}
	hwnd, err := newWinOwner(0, v.handle)
	if err != nil {
		t.Fatal(err)
	}
	v.hwnd = hwnd
	defer destroyWinOwner(hwnd)
	defer v.dismissLoading()
	// Keep the parent hidden throughout. Exercise the same child and WM_SIZE
	// handling without launching WebView2 or activating a desktop window.
	if !v.createLoading() {
		t.Fatal("native startup label not created")
	}
	child, _, _ := winUser.NewProc("GetDlgItem").Call(hwnd, 0x4654)
	if child == 0 || child != v.loading {
		t.Fatal("missing direct startup child")
	}
	var text [64]uint16
	winUser.NewProc("GetWindowTextW").Call(child, uintptr(unsafe.Pointer(&text[0])), uintptr(len(text)))
	if windows.UTF16ToString(text[:]) != "正在打开文件传输台…" {
		t.Fatal("unexpected startup message")
	}
	for _, dpi := range []int32{96, 144} {
		v.dpi = dpi
		v.setLoadingFont()
		width, height := v.scale(760), v.scale(540)
		winUser.NewProc("MoveWindow").Call(hwnd, 0, 0, uintptr(width), uintptr(height), 0)
		var rect windows.Rect
		winUser.NewProc("GetClientRect").Call(child, uintptr(unsafe.Pointer(&rect)))
		if rect.Right != width || rect.Bottom != height {
			t.Fatalf("startup child size at %d DPI: %+v", dpi, rect)
		}
	}
	v.handle(hwnd, 0x10, 0, 0) // WM_CLOSE while still waiting for the controller
	v.view = &webView{}
	if err := v.show(""); err != nil {
		t.Fatal(err)
	}
	if windows.IsWindowVisible(windows.HWND(hwnd)) || windows.IsWindow(windows.HWND(child)) || v.loading != 0 || v.loadingFont != 0 {
		t.Fatal("handoff restored a hidden frame or retained loading resources")
	}
	// KillTimer does not remove WM_TIMER messages already in the queue.
	v.controller = &webController{}
	v.handle(hwnd, 0x113, loadingTimer, 0)
	if v.loading != 0 || windows.IsWindowVisible(windows.HWND(hwnd)) {
		t.Fatal("stale loading timer redisplayed a ready frame")
	}
}

func TestWindowsControlLoadingTrayWake(t *testing.T) {
	const first, switched, tray windows.HWND = 10, 20, 30
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	v := &nativeControl{dpi: 96}
	hwnd, err := newWinOwner(0, v.handle)
	if err != nil {
		t.Fatal(err)
	}
	v.hwnd = hwnd
	defer func() {
		if !v.destroyed {
			destroyWinOwner(hwnd)
		}
	}()
	defer v.dismissLoading()
	if wakeLoading(first) || !v.createLoading() {
		t.Fatal("tray wake must become available only after label creation")
	}
	post := func(foreground windows.HWND) winMessage {
		t.Helper()
		if !wakeLoading(foreground) {
			t.Fatal("loading click would queue an ordinary reopen")
		}
		var msg winMessage
		const pmRemove = 1
		ok, _, _ := winUser.NewProc("PeekMessageW").Call(uintptr(unsafe.Pointer(&msg)), hwnd, wmLoadingOpen, wmLoadingOpen, pmRemove)
		if ok == 0 || msg.hwnd != hwnd || msg.msg != wmLoadingOpen || msg.w != 0 || msg.l != 0 {
			t.Fatal("expected a payload-free wake on the control STA")
		}
		return msg
	}
	// Take the wake without bringing a window to the foreground in this test.
	post(first)
	if takeLoadingWake(hwnd+1, true).pending {
		t.Fatal("unrelated window claimed the wake")
	}
	wake := takeLoadingWake(hwnd, false)
	if !wake.canActivate(first, tray) || wake.canActivate(switched, tray) || wake.canActivate(0, tray) || takeLoadingWake(hwnd, false).pending {
		t.Fatal("wake did not belong exclusively to the loading window or was consumed twice")
	}
	post(switched)
	wake = takeLoadingWake(hwnd, false)
	if !wake.canActivate(switched, tray) || !wake.canActivate(tray, tray) || wake.canActivate(first, tray) {
		t.Fatal("new click did not use its own foreground or recognize the tray menu owner")
	}
	for _, action := range []uint32{0x10, 0x05} { // WM_CLOSE, WM_SIZE/SIZE_MINIMIZED
		msg := post(first)
		v.handle(hwnd, action, 1, 0)
		winUser.NewProc("DispatchMessageW").Call(uintptr(unsafe.Pointer(&msg)))
		if windows.IsWindowVisible(windows.HWND(hwnd)) || takeLoadingWake(hwnd, false).pending {
			t.Fatal("late wake undid a newer hide/minimize")
		}
	}
	// Navigation wins the race against dispatch. Handoff must take the open
	// exactly once, and subsequent tray clicks must use the normal reopen.
	post(first)
	msg := post(tray)
	wake = v.dismissLoading()
	if !wake.pending || wake.foreground != tray || wake.canActivate(first, tray) || wake.canActivate(switched, tray) {
		t.Fatal("handoff would steal focus after leaving the tray menu")
	}
	if v.dismissLoading().pending || wakeLoading(switched) {
		t.Fatal("handoff lost or duplicated the request, or retained the tray destination")
	}
	winUser.NewProc("DispatchMessageW").Call(uintptr(unsafe.Pointer(&msg)))
	if windows.IsWindowVisible(windows.HWND(hwnd)) {
		t.Fatal("stale message reactivated the frame after handoff")
	}
	if !v.createLoading() {
		t.Fatal("cannot create label for destruction case")
	}
	post(first)
	winUser.NewProc("DestroyWindow").Call(hwnd)
	if !v.destroyed || wakeLoading(first) || v.dismissLoading().pending {
		t.Fatal("destroyed window retained a tray wake")
	}
}
