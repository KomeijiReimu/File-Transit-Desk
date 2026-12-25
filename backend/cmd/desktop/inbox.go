package main

import (
	"errors"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"time"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/fsutil"
	"filetrans-backend/internal/host"
)

// Resolve only saved locations. The control endpoint never launches a
// user-supplied command, URI or file, even when the selection is executable.
func sharedFolder(state host.State, id string) (string, error) {
	path := state.Inbox
	if id != "" {
		path = ""
		for _, item := range state.Settings.Resources {
			if item.ID == id {
				path = item.Path
				if item.Type == config.ResourceFile {
					path = filepath.Dir(path)
				}
				break
			}
		}
	}
	real, err := filepath.EvalSymlinks(path)
	if err != nil || !filepath.IsAbs(path) || path != real {
		return "", errors.New("文件夹位置已更改，请重新选择。")
	}
	if info, err := os.Stat(real); err != nil || !info.IsDir() {
		return "", errors.New("找不到这个文件夹。")
	}
	return real, nil
}

func revealDirectory(path string) error {
	command := "xdg-open"
	switch runtime.GOOS {
	case "darwin":
		command = "/usr/bin/open"
	case "windows":
		command = filepath.Join(os.Getenv("SystemRoot"), "explorer.exe")
		if !filepath.IsAbs(command) {
			return errors.New("找不到文件资源管理器。")
		}
	}
	cmd := exec.Command(command, path)
	if err := cmd.Start(); err != nil {
		return errors.New("无法打开文件夹，请复制路径后手动打开。")
	}
	go func() { _ = cmd.Wait() }()
	return nil
}

type inboxItem struct {
	Name       string    `json:"name"`
	Size       int64     `json:"size"`
	ModifiedAt time.Time `json:"modifiedAt"`
}

func (c *control) inbox(w http.ResponseWriter) {
	path, err := sharedFolder(c.engine.State(), "")
	if err != nil {
		reject(w, 409, err.Error())
		return
	}
	const limit = 5000
	listing, err := fsutil.ListDirectory(path, "", fsutil.ListOptions{ScanLimit: limit, Page: 1, PageSize: limit})
	if err != nil {
		reject(w, 409, "无法读取收件箱，请检查目录权限。")
		return
	}
	items := make([]inboxItem, 0, len(listing.Entries))
	for _, file := range listing.Entries {
		if file.Type == "file" {
			t, _ := time.Parse(time.RFC3339, file.ModifiedAt)
			items = append(items, inboxItem{file.Name, file.Size, t})
		}
	}
	sort.SliceStable(items, func(i, j int) bool { return items[i].ModifiedAt.After(items[j].ModifiedAt) })
	respond(w, 200, map[string]any{"items": items, "path": path, "truncated": listing.Truncated})
}
