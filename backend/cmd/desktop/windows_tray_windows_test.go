//go:build windows

package main

import (
	"runtime"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

func TestWindowsTrayShareStart(t *testing.T) {
	// Inspect the posted message on its owning thread without displaying a notification.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	hwnd, err := newWinOwner(0, func(hwnd uintptr, msg uint32, w, l uintptr) uintptr {
		r, _, _ := winDefaultProc.Call(hwnd, uintptr(msg), w, l)
		return r
	})
	if err != nil {
		t.Fatal(err)
	}
	defer destroyWinOwner(hwnd)
	if !winTrayWindow.CompareAndSwap(0, hwnd) {
		t.Fatal("unexpected active tray")
	}
	defer winTrayWindow.Store(0)
	peek := winUser.NewProc("PeekMessageW")
	for _, tc := range []struct {
		started bool
		body    string
		flags   uint32
	}{
		{true, "已开启共享。", 1},
		{false, "无法开启共享，请在主窗口查看原因。", 2},
	} {
		notifyShareStart(tc.started)
		var msg winMessage
		const pmRemove = 1
		ok, _, _ := peek.Call(uintptr(unsafe.Pointer(&msg)), hwnd, winTrayNotify, winTrayNotify, pmRemove)
		if ok == 0 || msg.msg != winTrayNotify || msg.l != 0 {
			t.Fatal("missing or invalid share notification")
		}
		balloon := shareStartBalloon(hwnd, 1, msg.w)
		if balloon == nil || windows.UTF16ToString(balloon.title[:]) != "文件传输台" ||
			windows.UTF16ToString(balloon.info[:]) != tc.body || balloon.infoFlags != tc.flags {
			t.Fatalf("incorrect tray notification for started=%t", tc.started)
		}
	}
	for _, unknown := range []uintptr{0, 3, ^uintptr(0)} {
		if shareStartBalloon(hwnd, 1, unknown) != nil {
			t.Fatal("unknown event must not display a notification")
		}
	}
}
