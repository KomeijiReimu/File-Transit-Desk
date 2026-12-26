//go:build windows

package main

import (
	"log"
	"os"
	"runtime"
	"sync"
	"sync/atomic"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	winUser        = windows.NewLazySystemDLL("user32.dll")
	winShell       = windows.NewLazySystemDLL("shell32.dll")
	winDefaultProc = winUser.NewProc("DefWindowProcW")
	winHandlers    sync.Map // HWND -> winHandler; never put Go pointers in native window data.
)

type winHandler func(hwnd uintptr, msg uint32, w, l uintptr) uintptr

type winClass struct {
	style                    uint32
	proc                     uintptr
	classExtra, windowExtra  int32
	instance                 windows.Handle
	icon, cursor, background uintptr
	menu, name               *uint16
}

// Register just one callback for both tray and dialog owners. NewCallback
// allocates permanent trampolines, so allocating one per picker would leak.
var registerWinClass = sync.OnceValues(func() (*winClass, error) {
	class := &winClass{name: windows.StringToUTF16Ptr("FileTransitDeskWindow")}
	if err := windows.GetModuleHandleEx(windows.GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT, nil, &class.instance); err != nil {
		return nil, err
	}
	class.proc = windows.NewCallback(func(hwnd uintptr, msg uint32, w, l uintptr) uintptr {
		if fn, ok := winHandlers.Load(hwnd); ok {
			return fn.(winHandler)(hwnd, msg, w, l)
		}
		r, _, _ := winDefaultProc.Call(hwnd, uintptr(msg), w, l)
		return r
	})
	if atom, _, err := winUser.NewProc("RegisterClassW").Call(uintptr(unsafe.Pointer(class))); atom == 0 {
		return nil, err
	}
	return class, nil
})

func newWinOwner(extraStyle uintptr, fn winHandler) (uintptr, error) {
	class, err := registerWinClass()
	if err != nil {
		return 0, err
	}
	const wsPopup = 0x80000000
	hwnd, _, err := winUser.NewProc("CreateWindowExW").Call(extraStyle, uintptr(unsafe.Pointer(class.name)),
		uintptr(unsafe.Pointer(windows.StringToUTF16Ptr("文件传输台"))), wsPopup, 0, 0, 0, 0, 0, 0, uintptr(class.instance), 0)
	if hwnd == 0 {
		return 0, err
	}
	winHandlers.Store(hwnd, fn)
	return hwnd, nil
}

func destroyWinOwner(hwnd uintptr) {
	winHandlers.Delete(hwnd)
	winUser.NewProc("DestroyWindow").Call(hwnd)
}

type winPoint struct{ x, y int32 }

type winMessage struct {
	hwnd    uintptr
	msg     uint32
	w, l    uintptr
	time    uint32
	pt      winPoint
	private uint32
}

// NOTIFYICONDATAW, including the versioned fields in the Windows 7+ ABI.
type winNotifyIcon struct {
	size                uint32
	hwnd                uintptr
	id, flags, callback uint32
	icon                uintptr
	tip                 [128]uint16
	state, mask         uint32
	info                [256]uint16
	version             uint32
	title               [64]uint16
	infoFlags           uint32
	guid                windows.GUID
	balloonIcon         uintptr
}

func loadTrayIcon() (uintptr, func()) {
	return loadControlIcon(false)
}

func loadControlIcon(large bool) (uintptr, func()) {
	var module windows.Handle
	if windows.GetModuleHandleEx(windows.GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT, nil, &module) == nil {
		metric := uintptr(49) // SM_CXSMICON
		if large {
			metric = 11 // SM_CXICON
		}
		size, _, _ := winUser.NewProc("GetSystemMetrics").Call(metric)
		if icon, _, _ := winUser.NewProc("LoadImageW").Call(uintptr(module), 1, 1, size, size, 0); icon != 0 {
			return icon, func() { winUser.NewProc("DestroyIcon").Call(icon) }
		}
	}
	if exe, err := os.Executable(); err == nil {
		var icon uintptr
		winShell.NewProc("ExtractIconExW").Call(uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(exe))), 0, 0, uintptr(unsafe.Pointer(&icon)), 1)
		if icon != 0 {
			return icon, func() { winUser.NewProc("DestroyIcon").Call(icon) }
		}
	}
	const idiApplication = 32512
	icon, _, _ := winUser.NewProc("LoadIconW").Call(0, idiApplication)
	return icon, func() {} // LoadIconW returns a shared icon.
}

const (
	winTrayMessage = 0x8001 // WM_APP + 1
	winTrayStop    = 0x8002
	winTrayNotify  = 0x8003
	winOpenCommand = 1
	winExitCommand = 2
)

var winTrayWindow atomic.Uintptr

// Only a result code crosses the window queue, never an error or path.
const (
	winShareStarted = iota + 1
	winShareStartFailed
)

func notifyShareStart(started bool) {
	hwnd := winTrayWindow.Load()
	if hwnd == 0 {
		return
	}
	event := uintptr(winShareStartFailed)
	if started {
		event = winShareStarted
	}
	winUser.NewProc("PostMessageW").Call(hwnd, winTrayNotify, event, 0)
}

func shareStartBalloon(hwnd uintptr, id uint32, event uintptr) *winNotifyIcon {
	const nifInfo, niifInfo, niifWarning = 0x10, 1, 2
	balloon := &winNotifyIcon{hwnd: hwnd, id: id, flags: nifInfo}
	balloon.size = uint32(unsafe.Sizeof(*balloon))
	copy(balloon.title[:], windows.StringToUTF16("文件传输台"))
	switch event {
	case winShareStarted:
		balloon.infoFlags = niifInfo
		copy(balloon.info[:], windows.StringToUTF16("已开启共享。"))
	case winShareStartFailed:
		balloon.infoFlags = niifWarning
		copy(balloon.info[:], windows.StringToUTF16("无法开启共享，请在主窗口查看原因。"))
	default:
		return nil
	}
	return balloon
}

func trayPopup(hwnd uintptr) uintptr {
	menu, _, _ := winUser.NewProc("CreatePopupMenu").Call()
	if menu == 0 {
		return 0
	}
	defer winUser.NewProc("DestroyMenu").Call(menu)
	appendItem := winUser.NewProc("AppendMenuW")
	appendItem.Call(menu, 0, winOpenCommand, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr("打开控制中心"))))
	appendItem.Call(menu, 0, winExitCommand, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr("退出文件传输台"))))
	var pos winPoint
	winUser.NewProc("GetCursorPos").Call(uintptr(unsafe.Pointer(&pos)))
	winUser.NewProc("SetForegroundWindow").Call(hwnd)
	const flags = 0x100 | 0x80 | 0x02 // TPM_RETURNCMD | TPM_NONOTIFY | TPM_RIGHTBUTTON
	cmd, _, _ := winUser.NewProc("TrackPopupMenu").Call(menu, flags, uintptr(pos.x), uintptr(pos.y), 0, hwnd, 0)
	winUser.NewProc("PostMessageW").Call(hwnd, 0, 0, 0) // WM_NULL lets the menu dismiss on outside clicks.
	return cmd
}

func startTray(reopen func(), quit func()) func() {
	open := func() {
		// Decide on the tray thread, before an ordinary reopen could queue
		// behind the in-progress creation and undo a subsequent WM_CLOSE.
		if !wakeLoading(windows.GetForegroundWindow()) {
			go reopen()
		}
	}
	ready := make(chan uintptr, 1)
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer close(ready)
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		icon, freeIcon := loadTrayIcon()
		defer freeIcon()
		const nifMessageIconTip = 1 | 2 | 4
		data := winNotifyIcon{id: 1, flags: nifMessageIconTip, icon: icon, callback: winTrayMessage}
		data.size = uint32(unsafe.Sizeof(data))
		copy(data.tip[:], windows.StringToUTF16("文件传输台"))
		shellNotify := winShell.NewProc("Shell_NotifyIconW")
		const nimAdd, nimModify, nimDelete = 0, 1, 2
		taskbarCreated, _, _ := winUser.NewProc("RegisterWindowMessageW").Call(uintptr(unsafe.Pointer(windows.StringToUTF16Ptr("TaskbarCreated"))))
		hwnd, err := newWinOwner(0, func(hwnd uintptr, msg uint32, w, l uintptr) uintptr {
			switch {
			case msg == winTrayStop:
				winUser.NewProc("EndMenu").Call()
				winUser.NewProc("PostQuitMessage").Call(0)
			case msg == winTrayNotify:
				if balloon := shareStartBalloon(hwnd, data.id, w); balloon != nil {
					shellNotify.Call(nimModify, uintptr(unsafe.Pointer(balloon)))
				}
			case msg == 0x10: // WM_CLOSE
				go quit()
			case taskbarCreated != 0 && msg == uint32(taskbarCreated):
				shellNotify.Call(nimAdd, uintptr(unsafe.Pointer(&data)))
			case msg == winTrayMessage && w == uintptr(data.id):
				switch l {
				case 0x202: // WM_LBUTTONUP
					open()
				case 0x205: // WM_RBUTTONUP
					switch trayPopup(hwnd) {
					case winOpenCommand:
						open()
					case winExitCommand:
						go quit()
					}
				}
			default:
				r, _, _ := winDefaultProc.Call(hwnd, uintptr(msg), w, l)
				return r
			}
			return 0
		})
		if err != nil {
			log.Printf("无法创建托盘窗口：%v", err)
			return
		}
		defer destroyWinOwner(hwnd)
		data.hwnd = hwnd
		if ok, _, _ := shellNotify.Call(nimAdd, uintptr(unsafe.Pointer(&data))); ok == 0 {
			log.Print("无法添加托盘图标。")
		}
		defer shellNotify.Call(nimDelete, uintptr(unsafe.Pointer(&data)))
		winTrayWindow.Store(hwnd)
		defer winTrayWindow.CompareAndSwap(hwnd, 0)
		ready <- hwnd
		get := winUser.NewProc("GetMessageW")
		dispatch := winUser.NewProc("DispatchMessageW")
		var msg winMessage
		for {
			r, _, _ := get.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
			if int32(r) <= 0 {
				return
			}
			dispatch.Call(uintptr(unsafe.Pointer(&msg)))
		}
	}()
	hwnd := <-ready
	return sync.OnceFunc(func() {
		select {
		case <-done:
			return
		default:
		}
		if hwnd != 0 {
			winUser.NewProc("SendMessageW").Call(hwnd, winTrayStop, 0, 0)
		}
		<-done
	})
}
