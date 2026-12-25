//go:build windows

package main

import (
	"errors"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

func openUI(rawURL string) error {
	u, err := url.Parse(rawURL)
	if err != nil || u.User != nil || (u.Scheme != "http" && u.Scheme != "https") ||
		strings.ContainsAny(rawURL, "\"\\ \t\r\n") {
		return errors.New("主控地址无效。")
	}
	switch u.Hostname() {
	case "127.0.0.1", "::1", "localhost":
	default:
		return errors.New("只能打开本机主控地址。")
	}

	// Never search PATH or the working directory, and never pass the URL to a shell.
	for _, folder := range []*windows.KNOWNFOLDERID{
		windows.FOLDERID_ProgramFilesX86, windows.FOLDERID_ProgramFiles, windows.FOLDERID_LocalAppData,
	} {
		root, err := windows.KnownFolderPath(folder, 0)
		if err != nil || !filepath.IsAbs(root) {
			continue
		}
		edge := filepath.Join(root, "Microsoft", "Edge", "Application", "msedge.exe")
		cmd := exec.Command(edge, "--app="+rawURL)
		if err := cmd.Start(); err == nil {
			_ = cmd.Process.Release()
			hideOwnConsole()
			return nil
		}
	}
	target, err := windows.UTF16PtrFromString(rawURL)
	if err != nil {
		return err
	}
	if err := windows.ShellExecute(0, windows.StringToUTF16Ptr("open"), target, nil, nil, windows.SW_SHOWNORMAL); err != nil {
		return err
	}
	hideOwnConsole()
	return nil
}

// Only hide a console created for this process, never a shared terminal. There
// is no console manipulation at startup, so -no-open retains its output.
func hideOwnConsole() {
	kernel := windows.NewLazySystemDLL("kernel32.dll")
	var pid uint32
	n, _, _ := kernel.NewProc("GetConsoleProcessList").Call(uintptr(unsafe.Pointer(&pid)), 1)
	if n == 1 && pid == windows.GetCurrentProcessId() {
		if hwnd, _, _ := kernel.NewProc("GetConsoleWindow").Call(); hwnd != 0 {
			winUser.NewProc("ShowWindow").Call(hwnd, windows.SW_HIDE)
		}
	}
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
