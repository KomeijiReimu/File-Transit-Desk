//go:build windows

package main

import (
	"errors"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

var (
	controlReleasePage = regexp.MustCompile(`^https://github\.com/KomeijiReimu/File-Transit-Desk/releases/tag/v?[0-9]+\.[0-9]+\.[0-9]+$`)
	controlGuestPage   = regexp.MustCompile(`^/(?:share/[a-zA-Z0-9_-]+)?$`)
)

// Only the service's IP-based guest links and this product's release pages
// may leave the host. No Control API, credentials, queries or fragments.
func externalControlLink(raw, document string, userInitiated bool) bool {
	if !userInitiated || document == "" || strings.ContainsAny(raw, "?#%\\\" \t\r\n") {
		return false
	}
	if controlReleasePage.MatchString(raw) {
		return true
	}
	u, err := url.Parse(raw)
	if err != nil || u.User != nil || (u.Scheme != "http" && u.Scheme != "https") || !controlGuestPage.MatchString(u.Path) {
		return false
	}
	addr, err := netip.ParseAddr(u.Hostname())
	if err != nil || addr.IsUnspecified() || addr.IsMulticast() {
		return false
	}
	portText := u.Port()
	if portText == "" {
		if strings.HasSuffix(u.Host, ":") {
			return false
		}
		// WebView2 omits default ports when canonicalizing a link.
		portText = "80"
		if u.Scheme == "https" {
			portText = "443"
		}
	}
	port, err := strconv.ParseUint(portText, 10, 16)
	if err != nil || port == 0 {
		return false
	}
	control, err := url.Parse(document)
	return err == nil && (!addr.Unmap().IsLoopback() || strconv.FormatUint(port, 10) != control.Port())
}

func openControlLink(raw, document string, userInitiated bool) {
	if !externalControlLink(raw, document, userInitiated) {
		return
	}
	if target, err := windows.UTF16PtrFromString(raw); err == nil {
		_ = windows.ShellExecute(0, windows.StringToUTF16Ptr("open"), target, nil, nil, windows.SW_SHOWNORMAL)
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
