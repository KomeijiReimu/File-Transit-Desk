//go:build windows

package main

import (
	"flag"
	"io"
	"log"
	"os"
	"sync"
	"syscall"

	"golang.org/x/sys/windows"
)

func init() {
	// flag.Parse can exit directly on -help, before run returns to main.
	if commandLineMode(os.Args[1:]) {
		if attachCommandConsole() {
			watchConsoleQuit = watchAttachedConsole
		}
		return
	}
	reportStartupFailure = func() {
		showDesktopError("文件传输台无法启动。请检查数据目录是否可读写，或在终端中使用 -no-open 启动并查看错误信息。")
	}
}

// Use flag's actual boolean and argument rules: -no-open=false is graphical,
// and a value consumed by -data or -send must never be mistaken for a flag.
func commandLineMode(args []string) bool {
	f := flag.NewFlagSet("desktop", flag.ContinueOnError)
	f.SetOutput(io.Discard)
	f.String("data", "", "")
	send := f.String("send", "", "")
	initOnly := f.Bool("init", false, "")
	serve := f.Bool("serve", false, "")
	noOpen := f.Bool("no-open", false, "")
	version := f.Bool("version", false, "")
	err := f.Parse(args)
	return err == flag.ErrHelp || *version || *send == "" && (*initOnly || *serve || *noOpen)
}

func attachCommandConsole() bool {
	streams := []struct {
		id       uint32
		device   string
		file     **os.File
		original windows.Handle
	}{
		{windows.STD_INPUT_HANDLE, "CONIN$", &os.Stdin, 0},
		{windows.STD_OUTPUT_HANDLE, "CONOUT$", &os.Stdout, 0},
		{windows.STD_ERROR_HANDLE, "CONOUT$", &os.Stderr, 0},
	}
	// AttachConsole may replace the process standard handle table. Preserve
	// each inherited file, pipe or NUL independently, including mixed redirection.
	var inherited bool
	for i, s := range streams {
		h, err := windows.GetStdHandle(s.id)
		if err == nil && h != 0 && h != windows.InvalidHandle {
			if kind, err := windows.GetFileType(h); err == nil && kind != windows.FILE_TYPE_UNKNOWN {
				streams[i].original = h
				inherited = true
			}
		}
	}
	kernel := windows.NewLazySystemDLL("kernel32.dll")
	const parentProcess = 0xffffffff
	ok, _, err := kernel.NewProc("AttachConsole").Call(parentProcess)
	if ok == 0 {
		if err == windows.ERROR_ACCESS_DENIED || inherited { // already attached or explicitly redirected
			return false
		}
		if ok, _, _ := kernel.NewProc("AllocConsole").Call(); ok == 0 {
			return false
		}
	}
	for _, s := range streams {
		if s.original != 0 {
			_ = windows.SetStdHandle(s.id, s.original)
			continue
		}
		h, _ := windows.GetStdHandle(s.id)
		var mode uint32
		if windows.GetConsoleMode(h, &mode) == nil {
			*s.file = os.NewFile(uintptr(h), s.device)
		} else if file, err := os.OpenFile(s.device, os.O_RDWR, 0); err == nil {
			*s.file = file
			_ = windows.SetStdHandle(s.id, windows.Handle(file.Fd()))
		}
	}
	// Go caches the standard files and the default logger before package init.
	syscall.Stdin, syscall.Stdout, syscall.Stderr = syscall.Handle(os.Stdin.Fd()), syscall.Handle(os.Stdout.Fd()), syscall.Handle(os.Stderr.Fd())
	windows.Stdin, windows.Stdout, windows.Stderr = windows.Handle(syscall.Stdin), windows.Handle(syscall.Stdout), windows.Handle(syscall.Stderr)
	log.SetOutput(os.Stderr)
	return true
}

// Both AttachConsole and AllocConsole reset the Go runtime's handler table.
// Reconnect just this process to the same graceful shutdown path as SIGINT.
func watchAttachedConsole(quit func()) func() {
	set := windows.NewLazySystemDLL("kernel32.dll").NewProc("SetConsoleCtrlHandler")
	done := make(chan struct{})
	handler := windows.NewCallback(func(event uint32) uintptr {
		switch event {
		case windows.CTRL_C_EVENT, windows.CTRL_BREAK_EVENT:
			quit()
		case windows.CTRL_CLOSE_EVENT, windows.CTRL_LOGOFF_EVENT, windows.CTRL_SHUTDOWN_EVENT:
			quit()
			<-done // Windows terminates the process when this callback returns.
		default:
			return 0
		}
		return 1
	})
	set.Call(handler, 1)
	return func() {
		set.Call(handler, 0)
		close(done)
	}
}

// Never send a launch URL, filesystem path, command argument or raw error to
// a dialog. A failed graphical launch does not change the selected run mode.
func showDesktopError(message string) {
	_, _ = windows.MessageBox(0, windows.StringToUTF16Ptr(message), windows.StringToUTF16Ptr("文件传输台"), windows.MB_OK|windows.MB_ICONERROR)
}

var controlWindowFailure = sync.OnceFunc(func() {
	showDesktopError("无法打开控制中心。请检查 Microsoft Edge WebView2 运行时，或退出程序后在终端中使用 -no-open 启动。")
})
