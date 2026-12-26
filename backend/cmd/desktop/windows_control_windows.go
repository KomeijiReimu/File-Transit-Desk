//go:build windows

package main

import (
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"

	"golang.org/x/sys/windows"
)

var (
	errControlWindow = errors.New("无法打开控制中心。")
	controlLink      = regexp.MustCompile(`^http://127\.0\.0\.1:([1-9][0-9]{0,4})/control#key=[a-zA-Z0-9_-]{43}$`)
)

// Empty target means activate only. Implementations own their HWND and never
// search for an existing window by title, executable name, or browser profile.
type controlWindow interface {
	alive() bool
	present(target string) error
	stop()
}

type windowOwner struct {
	mu       sync.Mutex
	closed   bool
	create   func() (controlWindow, error)
	window   controlWindow
	base     string
	revision uint64
}

func (c *control) newControlWindow(dataDir string) (show func(func() (string, error), bool) error, close func()) {
	owner := &windowOwner{create: func() (controlWindow, error) {
		private := filepath.Join(dataDir, "private")
		if !filepath.IsAbs(private) || os.MkdirAll(private, 0700) != nil {
			return nil, errControlWindow
		}
		if view := startWebView(filepath.Join(private, "WebView2"), c); view != nil {
			return view, nil
		}
		return startEdgeWindow(private)
	}}
	return func(launch func() (string, error), refresh bool) error {
		if err := owner.show(launch, refresh); err != nil {
			if !errors.Is(err, os.ErrClosed) {
				controlWindowFailure()
			}
			return err
		}
		return nil
	}, owner.close
}

func (o *windowOwner) show(launch func() (string, error), refresh bool) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.closed {
		return os.ErrClosed
	}
	if o.window != nil && !o.window.alive() {
		o.discard()
	}
	if o.window == nil {
		window, err := o.create()
		if err != nil {
			return err
		}
		o.window = window
		refresh = true
	}
	var target string
	if refresh {
		raw, err := launch()
		match := controlLink.FindStringSubmatch(raw)
		if err != nil || match == nil {
			o.discard()
			return errControlWindow
		}
		base, fragment, _ := strings.Cut(raw, "#")
		if _, err := strconv.ParseUint(match[1], 10, 16); err != nil || o.base != "" && base != o.base {
			o.discard()
			return errControlWindow
		}
		o.base = strings.Clone(base)
		// Changing only the fragment would not reload the document and the
		// startup code that consumes the one-time key would not run again.
		target = base
		if o.revision != 0 {
			target += "?reopen=" + strconv.FormatUint(o.revision, 10)
		}
		o.revision++
		target += "#" + fragment
	}
	if err := o.window.present(target); err != nil {
		o.discard()
		return errControlWindow
	}
	return nil
}

func (o *windowOwner) discard() {
	if o.window != nil {
		o.window.stop()
		o.window = nil
	}
}

func (o *windowOwner) close() {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.closed = true
	o.discard()
}

func activateControl(hwnd uintptr) {
	command := uintptr(windows.SW_SHOW)
	if iconic, _, _ := winUser.NewProc("IsIconic").Call(hwnd); iconic != 0 {
		command = windows.SW_RESTORE
	}
	show := "ShowWindowAsync"
	if tid, _ := windows.GetWindowThreadProcessId(windows.HWND(hwnd), nil); tid == windows.GetCurrentThreadId() {
		show = "ShowWindow"
	}
	winUser.NewProc(show).Call(hwnd, command)
	winUser.NewProc("SetForegroundWindow").Call(hwnd)
}
