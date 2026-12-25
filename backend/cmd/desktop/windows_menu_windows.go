//go:build windows

package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"golang.org/x/sys/windows/registry"
)

// Only files, never Directory or Folder. No path component is supplied by a
// request, the executable name, or the selected file.
const (
	winShareVerb  = `Software\Classes\*\shell\FileTransitDesk.Share`
	winShareLabel = "用文件传输台分享"
)

var (
	winMenuMu          sync.Mutex
	errWinMenuConflict = errors.New("右键菜单项已被占用或修改，未更改现有设置。")
)

func winShareCommand() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	// Explorer expands % placeholders even in a quoted command template. Only
	// its own quoted file placeholder is allowed; never invoke cmd or PowerShell.
	if !filepath.IsAbs(exe) || strings.ContainsAny(exe, "\"%\x00\r\n") {
		return "", errors.New("无法注册右键菜单，请将程序移到不含百分号的路径。")
	}
	return `"` + exe + `" -send "%1"`, nil
}

func winMenuValue(key registry.Key, name, want string) bool {
	value, kind, err := key.GetStringValue(name)
	return err == nil && kind == registry.SZ && value == want
}

// An existing verb must match this installation exactly. Refuse to adopt or
// delete an entry with a different executable, extra values or extra subkeys.
func openWinShareVerb(command string) (registry.Key, error) {
	key, err := registry.OpenKey(registry.CURRENT_USER, winShareVerb, registry.READ)
	if errors.Is(err, registry.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	info, err := key.Stat()
	if err != nil || info.ValueCount != 2 || info.SubKeyCount != 1 ||
		!winMenuValue(key, "", winShareLabel) || !winMenuValue(key, "MultiSelectModel", "Single") {
		key.Close()
		return 0, errWinMenuConflict
	}
	child, err := registry.OpenKey(key, "command", registry.READ)
	if err != nil {
		key.Close()
		return 0, errWinMenuConflict
	}
	defer child.Close()
	info, err = child.Stat()
	if err != nil || info.ValueCount != 1 || info.SubKeyCount != 0 || !winMenuValue(child, "", command) {
		key.Close()
		return 0, errWinMenuConflict
	}
	return key, nil
}

func contextMenuEnabled() bool {
	winMenuMu.Lock()
	defer winMenuMu.Unlock()
	command, err := winShareCommand()
	if err != nil {
		return false
	}
	key, err := openWinShareVerb(command)
	if err != nil || key == 0 {
		return false
	}
	key.Close()
	return true
}

func contextMenu(enabled bool) error {
	winMenuMu.Lock()
	defer winMenuMu.Unlock()
	command, err := winShareCommand()
	if err != nil {
		return err
	}
	key, err := openWinShareVerb(command)
	if err != nil {
		return err
	}
	if key != 0 {
		defer key.Close()
	}
	if enabled == (key != 0) {
		return nil
	}
	if enabled {
		err = createWinShareVerb(command)
	} else if err = registry.DeleteKey(key, "command"); err == nil {
		err = registry.DeleteKey(registry.CURRENT_USER, winShareVerb)
	}
	if err == nil {
		const shcneAssocChanged = 0x08000000
		winShell.NewProc("SHChangeNotify").Call(shcneAssocChanged, 0, 0, 0)
	}
	return err
}

func createWinShareVerb(command string) (err error) {
	key, existing, err := registry.CreateKey(registry.CURRENT_USER, winShareVerb, registry.CREATE_SUB_KEY|registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer key.Close()
	if existing { // Another process created the verb after the ownership check.
		return errWinMenuConflict
	}
	defer func() {
		if err != nil {
			// Nonrecursive: never remove a foreign subkey, even on rollback.
			_ = registry.DeleteKey(registry.CURRENT_USER, winShareVerb)
		}
	}()
	if err = key.SetStringValue("", winShareLabel); err != nil {
		return err
	}
	if err = key.SetStringValue("MultiSelectModel", "Single"); err != nil {
		return err
	}
	child, existing, err := registry.CreateKey(key, "command", registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer child.Close()
	if existing {
		return errWinMenuConflict
	}
	if err = child.SetStringValue("", command); err != nil {
		_ = registry.DeleteKey(key, "command")
	}
	return err
}
