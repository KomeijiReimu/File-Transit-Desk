// Package mobile exposes a quick-transfer host to the Android app. Callers can
// register private copies by name, never supply arbitrary host configuration.
package mobile

import (
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/fsutil"
	"filetrans-backend/internal/host"
)

var (
	appFiles   = regexp.MustCompile(`^(/data/data|(/data|/mnt/expand/[a-zA-Z0-9-]+)/user/[0-9]+)/desk\.transit/files$`)
	copyID     = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	unsafePath = errors.New("只能分享应用内的收件箱和已导入的文件。")

	missingFile     = errors.New("找不到这个文件，请刷新后重试。")
	unavailableFile = errors.New("无法使用这个文件，请刷新后重试。")
)

func fileIssue(err error) error {
	if os.IsNotExist(err) {
		return missingFile
	}
	return unavailableFile
}

type Client struct {
	mu         sync.Mutex
	root       string
	controller *host.Controller
}

func Open(filesDir string) (*Client, error) {
	files, err := filepath.EvalSymlinks(filesDir)
	if err != nil || !appFiles.MatchString(files) {
		return nil, unsafePath
	}
	return openDesk(filepath.Join(files, "transit"))
}

func openDesk(root string) (*Client, error) {
	// The legacy inbox remains readable on-device, never a visitor resource.
	for _, dir := range []string{root, filepath.Join(root, "inbox"), filepath.Join(root, "desk-inbox"), filepath.Join(root, "outbox"), filepath.Join(root, "private")} {
		if err := os.Mkdir(dir, 0700); err != nil && !os.IsExist(err) {
			return nil, err
		}
		if info, err := os.Lstat(dir); err != nil || !info.IsDir() {
			return nil, unsafePath
		}
	}
	controller, err := host.NewDesk(root)
	if err != nil {
		return nil, err
	}
	return &Client{root: root, controller: controller}, nil
}

func (c *Client) Snapshot() (string, error) {
	state := c.controller.State()
	transfers := c.controller.Transfers()
	state.Active = len(transfers)
	state.WaitingForTransfers = state.WaitingForTransfers && state.Active > 0
	sizes := make(map[string]int64)
	for _, r := range state.Settings.Resources {
		if r.Type != "file" {
			continue
		}
		path, info, err := c.checkedCopy(strings.TrimPrefix(r.Path, filepath.Join(c.root, "outbox")+string(filepath.Separator)), r.Disabled)
		if err == nil && path == r.Path && info != nil {
			sizes[r.ID] = info.Size()
		}
	}
	var activity any
	var activityError string
	if state.Running {
		if result, err := c.controller.DeskActivity(state.ManagementID); err == nil {
			activity = result
		} else {
			// Failed activity queries must not tear down the foreground service.
			activityError = "暂时无法读取访问记录，请刷新重试。"
		}
	}
	data, err := json.Marshal(struct {
		host.State
		Transfers     any              `json:"transfers"`
		Sizes         map[string]int64 `json:"sizes"`
		Activity      any              `json:"activity,omitempty"`
		ActivityError string           `json:"activityError,omitempty"`
	}{state, transfers, sizes, activity, activityError})
	return string(data), err
}

func (c *Client) Cancel(id string) error { return c.controller.Cancel(id) }

// One generated directory per copy preserves original filenames, even on
// collisions. Both path components are checked independently before use.
func (c *Client) copyPath(relative string) (string, error) {
	path, _, err := c.checkedCopy(relative, false)
	return path, err
}

// A paused import may have been deleted. Still reject non-canonical paths,
// missing roots and links (including dangling links) at either component.
func (c *Client) checkedCopy(relative string, paused bool) (string, os.FileInfo, error) {
	id, name, ok := strings.Cut(relative, "/")
	if !ok || !copyID.MatchString(id) || !fsutil.ValidResourcePathText(name) || name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\\\x00") {
		return "", nil, unsafePath
	}
	outbox := filepath.Join(c.root, "outbox")
	if resolved, err := filepath.EvalSymlinks(outbox); err != nil {
		return "", nil, fileIssue(err)
	} else if resolved != outbox {
		return "", nil, unsafePath
	}
	directory := filepath.Join(outbox, id)
	path := filepath.Join(directory, name)
	if info, err := os.Lstat(directory); paused && os.IsNotExist(err) {
		return path, nil, nil
	} else if err != nil {
		return "", nil, fileIssue(err)
	} else if !info.IsDir() {
		return "", nil, unsafePath
	}
	info, err := os.Lstat(path)
	if paused && os.IsNotExist(err) {
		return path, nil, nil
	}
	if err != nil {
		return "", nil, fileIssue(err)
	}
	if !info.Mode().IsRegular() {
		return "", nil, unsafePath
	}
	return path, info, nil
}

func (c *Client) validate(s host.Settings) error {
	if s.Mode != "quick" || (s.Access != "open" && s.Access != "password") {
		return errors.New("请使用免密访问或访问密码。")
	}
	ip := net.ParseIP(s.Host)
	if !s.AutoHost && !ip.IsPrivate() && s.Host != "127.0.0.1" {
		return errors.New("请选择局域网地址或「仅本机」。")
	}
	if s.Port < 1 || s.Port > 65535 {
		return errors.New("请输入 1 到 65535 之间的端口号。")
	}
	inbox := false
	for _, r := range s.Resources {
		if r.ID == "inbox" {
			if inbox || r.Disabled || r.Type != "directory" || !r.AllowUpload || r.AllowDownload || r.Path != filepath.Join(c.root, "desk-inbox") {
				return unsafePath
			}
			if info, err := os.Lstat(r.Path); err != nil || !info.IsDir() {
				return unsafePath
			}
			inbox = true
			continue
		}
		relative, ok := strings.CutPrefix(r.Path, filepath.Join(c.root, "outbox")+string(filepath.Separator))
		if !ok || r.Type != "file" || !r.AllowDownload || r.AllowUpload {
			return unsafePath
		}
		path, _, err := c.checkedCopy(relative, r.Disabled)
		if err != nil {
			return err
		}
		if r.Path != path {
			return unsafePath
		}
	}
	if !inbox {
		return unsafePath
	}
	return nil
}

func (c *Client) update(edit func(*host.Settings) error) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	state := c.controller.State()
	if state.Stopping {
		return errors.New("共享正在停止，请稍后再试。")
	}
	s := state.Settings
	s.Resources = append([]config.Dir(nil), s.Resources...)
	if err := edit(&s); err != nil {
		return err
	}
	if state.Running && s.AutoHost {
		return errors.New("请连接 Wi-Fi 后再切换到自动选择。")
	}
	if err := c.validate(s); err != nil {
		return err
	}
	return c.controller.Apply(s)
}

func (c *Client) Configure(address string, port int32) error {
	return c.update(func(s *host.Settings) error {
		s.Host, s.Port, s.AutoHost = address, int(port), false
		return nil
	})
}

// Remember automatic selection while offline. Start always requires a concrete
// address from the Android network selector, never a desktop route fallback.
func (c *Client) ConfigureAuto(port int32) error {
	return c.update(func(s *host.Settings) error {
		s.AutoHost, s.Port = true, int(port)
		return nil
	})
}

func (c *Client) SetPassword(password string) error {
	return c.update(func(s *host.Settings) error {
		s.Access, s.AccessPassword = "password", password
		if password == "" {
			s.Access = "open"
		}
		return nil
	})
}

func (c *Client) SetLimits(totalMB, fileMB int32) error {
	return c.update(func(s *host.Settings) error {
		s.UploadMaxMB, s.UploadMaxFileMB = int(totalMB), int(fileMB)
		return nil
	})
}

func (c *Client) SetVisitorChat(enabled bool) error {
	return c.update(func(s *host.Settings) error {
		s.VisitorChat = enabled
		return nil
	})
}

// The caller supplies the generation it saw before dispatch. Do not substitute
// the current ID: Apply can replace the store without changing the Android owner.
func (c *Client) SendMessage(managementID, body string) error {
	return c.controller.DeskSend(managementID, body)
}

type message struct {
	ID     int64  `json:"id"`
	Author string `json:"author"`
	Body   string `json:"body"`
	Mine   bool   `json:"mine"`
}

func (c *Client) Messages(managementID string) (string, error) {
	items, err := c.controller.DeskMessages(managementID)
	if err != nil {
		return "", err
	}
	out := make([]message, 0, len(items))
	for _, m := range items {
		author := "访客"
		if m.Mine {
			author = "我"
		}
		out = append(out, message{m.ID, author, m.Body, m.Mine})
	}
	data, err := json.Marshal(out)
	return string(data), err
}

func (c *Client) Include(batch string) error {
	return c.update(func(s *host.Settings) error {
		var copies []string
		if err := json.Unmarshal([]byte(batch), &copies); err != nil || len(copies) == 0 || len(copies) > 100 {
			return errors.New("每次可导入 1 至 100 个文件。")
		}
		for _, relative := range copies {
			path, err := c.copyPath(relative)
			if err != nil {
				return err
			}
			s.Resources = append(s.Resources, config.Dir{Name: filepath.Base(path), Path: path, Type: "file", AllowDownload: true})
		}
		return nil
	})
}

func (c *Client) editFile(id string, edit func(*config.Dir)) error {
	return c.update(func(s *host.Settings) error {
		for i := range s.Resources {
			r := &s.Resources[i]
			if id != "" && id != "inbox" && r.ID == id && r.Type == "file" {
				edit(r)
				return nil
			}
		}
		if id == "" || id == "inbox" {
			return unsafePath
		}
		return missingFile
	})
}

func (c *Client) Toggle(id string, enabled bool) error {
	return c.editFile(id, func(r *config.Dir) { r.Disabled = !enabled })
}

func (c *Client) Rename(id, name string) error {
	name = strings.TrimSpace(name)
	if name == "" || len(name) > 240 || fsutil.SafeName(name) != name || !fsutil.ValidResourcePathText(name) {
		return errors.New("请输入有效的共享名称，不能包含路径分隔符或控制字符。")
	}
	return c.editFile(id, func(r *config.Dir) { r.Name = name })
}

// Apply may have committed a profile even if restarting the listener failed.
// Only clean up a staged copy if neither the live nor the saved profile owns it.
func (c *Client) CanDiscardCopy(relative string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	path, err := c.copyPath(relative)
	if err != nil {
		return false
	}
	for _, r := range c.controller.State().Settings.Resources {
		if r.Path == path {
			return false
		}
	}
	profile, err := config.LoadHostProfile(filepath.Join(c.root, "private", "host.yaml"))
	if err != nil {
		return os.IsNotExist(err)
	}
	groups := [][]config.Dir{profile.Resources, profile.ServicePaused}
	if profile.Visitor != nil {
		groups = append(groups, profile.Visitor.Resources, profile.Visitor.Paused)
	}
	for _, files := range groups {
		for _, r := range files {
			if r.Path == path {
				return false
			}
		}
	}
	return true
}

func (c *Client) Remove(id string) error {
	var path string
	err := c.update(func(s *host.Settings) error {
		for i, r := range s.Resources {
			if r.ID != id || id == "" || id == "inbox" || r.Type != "file" {
				continue
			}
			path = r.Path
			s.Resources = append(s.Resources[:i], s.Resources[i+1:]...)
			return nil
		}
		if id == "" || id == "inbox" {
			return unsafePath
		}
		return missingFile
	})
	relative := strings.TrimPrefix(path, filepath.Join(c.root, "outbox")+string(filepath.Separator))
	if path != "" && path != relative && c.CanDiscardCopy(relative) {
		if removeErr := os.Remove(path); removeErr != nil {
			return errors.Join(err, fileIssue(removeErr))
		}
		_ = os.Remove(filepath.Dir(path)) // Only if empty.
	}
	return err
}

func (c *Client) Start() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	s := c.controller.State().Settings
	// Only Android can identify a Wi-Fi network. Never bind the generic
	// desktop fallback, even when file imports preceded the first start.
	if s.AutoHost {
		return errors.New("请连接 Wi-Fi 或选择仅本机。")
	}
	if err := c.validate(s); err != nil {
		return err
	}
	return c.controller.Start()
}

func (c *Client) Stop() error { return c.controller.Stop() }

func (c *Client) StopNow() error { return c.controller.StopNow() }

func (c *Client) Close() error { return c.controller.Close() }

func (c *Client) Link(id string) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, r := range c.controller.State().Settings.Resources {
		if r.ID == id && r.Disabled {
			return "", errors.New("此文件已暂停共享。请先恢复共享，再创建链接。")
		}
	}
	if id == "inbox" {
		return c.controller.Link(id, "upload")
	}
	return c.controller.Link(id, "download")
}
