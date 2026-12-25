package main

import (
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"filetrans-backend/internal/fsutil"
)

// A browser drag supplies bytes, not an OS path. Only make a new local copy;
// making it visible to visitors requires a separate authenticated save.
func (c *control) importFile(w http.ResponseWriter, r *http.Request) {
	name := r.URL.Query().Get("name")
	if !fsutil.ValidResourcePathText(name) || !filepath.IsLocal(name) || fsutil.SafeName(name) != name || strings.ContainsAny(name, `:\/`) || r.ContentLength < 0 {
		reject(w, 400, "无法导入这个文件。可用「添加共享内容」直接共享原文件。")
		return
	}
	state := c.engine.State()
	if state.Stopping {
		reject(w, 409, "共享正在停止，请稍后再试。")
		return
	}
	root := filepath.Join(c.dataDir, "outbox")
	if err := os.MkdirAll(root, 0700); err != nil {
		reject(w, 500, "无法创建本机发件箱。")
		return
	}
	if real, err := filepath.EvalSymlinks(root); err != nil || real != root {
		reject(w, 409, "发件箱路径已更改，请检查数据目录。")
		return
	}
	free, _, err := fsutil.AvailableDiskSpace(root)
	if err != nil || uint64(r.ContentLength)+256<<20 > free {
		reject(w, 507, "无法确认有足够的空间保存副本。可用「添加共享内容」直接共享原文件。")
		return
	}
	dir, err := os.MkdirTemp(root, "copy-")
	if err != nil {
		reject(w, 500, "无法写入本机发件箱。")
		return
	}
	path := filepath.Join(dir, name)
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0600)
	if err != nil {
		_ = os.Remove(dir)
		reject(w, 400, "无法创建文件，请检查文件名。")
		return
	}
	// The ordinary control timeout should not limit large file copies.
	_ = http.NewResponseController(w).SetReadDeadline(time.Time{})
	_, err = io.CopyN(f, r.Body, r.ContentLength)
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err != nil || closeErr != nil {
		_ = os.Remove(path)
		_ = os.Remove(dir)
		reject(w, 500, "复制失败。请检查可用空间，或用「添加共享内容」直接共享原文件。")
		return
	}
	respond(w, 200, map[string]string{"path": path})
}

const repo = "KomeijiReimu/File-Transit-Desk"

var stableVersion = regexp.MustCompile(`^v?[0-9]+\.[0-9]+\.[0-9]+$`)

// A user-initiated lookup only. No machine identifier or control credentials
// are sent to GitHub, and the response cannot choose an arbitrary link.
func checkUpdate(w http.ResponseWriter, r *http.Request) {
	client := http.Client{Timeout: 8 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	request, _ := http.NewRequestWithContext(r.Context(), http.MethodGet, "https://api.github.com/repos/"+repo+"/releases/latest", nil)
	response, err := client.Do(request)
	if err != nil {
		reject(w, 502, "无法连接 GitHub，请稍后重试。")
		return
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusNotFound {
		reject(w, 404, "目前还没有正式发布的版本。")
		return
	}
	var release struct {
		Tag string `json:"tag_name"`
	}
	if response.StatusCode != 200 || json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(&release) != nil || !stableVersion.MatchString(release.Tag) {
		reject(w, 502, "暂时无法获取版本信息，请稍后重试。")
		return
	}
	respond(w, 200, map[string]any{"version": release.Tag, "url": "https://github.com/" + repo + "/releases/tag/" + release.Tag, "current": strings.TrimPrefix(version, "v") == strings.TrimPrefix(release.Tag, "v")})
}
