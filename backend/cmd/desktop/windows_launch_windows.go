//go:build windows

package main

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

func openControlLink(raw, document string, userInitiated bool) {
	if !externalControlLink(raw, document, userInitiated) {
		return
	}
	if err := launchControlURL(raw); err != nil {
		showDesktopError("无法打开链接。请检查 Windows 的默认浏览器设置。")
	}
}

var launchControlURL = shellOpenURL

func shellOpenURL(raw string) error {
	target, err := windows.UTF16PtrFromString(raw)
	if err != nil {
		return err
	}
	// Shell extensions may use COM. This runs off the WebView2 callback thread.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if hr, _, _ := winOLE.NewProc("OleInitialize").Call(0); int32(hr) < 0 {
		return errControlWindow
	}
	defer winOLE.NewProc("OleUninitialize").Call()
	return windows.ShellExecute(0, windows.StringToUTF16Ptr("open"), target, nil, nil, windows.SW_SHOWNORMAL)
}

const (
	winRunKey  = `Software\Microsoft\Windows\CurrentVersion\Run`
	winRunName = "FileTransitDesk"
)

func winRunCommand() (string, error) {
	path, err := os.Executable()
	if err != nil {
		return "", err
	}
	// Run accepts at most 260 characters. Never inherit command-line arguments,
	// console URLs, access tokens or paths to resources from the current session.
	command := `"` + path + `"`
	if !filepath.IsAbs(path) || strings.ContainsRune(path, '"') || len(windows.StringToUTF16(command)) > 260 {
		return "", errors.New("无法设置开机自启动，请将程序移到较短的路径。")
	}
	return command, nil
}

func autostart(enabled bool) error {
	if !enabled {
		key, err := registry.OpenKey(registry.CURRENT_USER, winRunKey, registry.SET_VALUE)
		if errors.Is(err, registry.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		defer key.Close()
		if err := key.DeleteValue(winRunName); !errors.Is(err, registry.ErrNotExist) {
			return err
		}
		return nil
	}
	command, err := winRunCommand()
	if err != nil {
		return err
	}
	key, _, err := registry.CreateKey(registry.CURRENT_USER, winRunKey, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer key.Close()
	return key.SetStringValue(winRunName, command)
}

func autostartEnabled() bool {
	command, err := winRunCommand()
	if err != nil {
		return false
	}
	key, err := registry.OpenKey(registry.CURRENT_USER, winRunKey, registry.QUERY_VALUE)
	if err != nil {
		return false
	}
	defer key.Close()
	value, kind, err := key.GetStringValue(winRunName)
	return err == nil && kind == registry.SZ && strings.EqualFold(value, command)
}
