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
	"filetrans-backend/internal/host"
)

var (
	appFiles   = regexp.MustCompile(`^(/data/data|(/data|/mnt/expand/[a-zA-Z0-9-]+)/user/[0-9]+)/desk\.transit/files$`)
	copyID     = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	unsafePath = errors.New("只能分享应用内的收件箱和已导入的文件。")
)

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
	root := filepath.Join(files, "transit")
	for _, dir := range []string{root, filepath.Join(root, "inbox"), filepath.Join(root, "outbox"), filepath.Join(root, "private")} {
		if err := os.Mkdir(dir, 0700); err != nil && !os.IsExist(err) {
			return nil, err
		}
		if info, err := os.Lstat(dir); err != nil || !info.IsDir() {
			return nil, unsafePath
		}
	}
	controller, err := host.New(root)
	if err != nil {
		return nil, err
	}
	return &Client{root: root, controller: controller}, nil
}

func (c *Client) Snapshot() (string, error) {
	state := c.controller.State()
	transfers := c.controller.Transfers()
	state.Active = len(transfers)
	data, err := json.Marshal(struct {
		host.State
		Transfers any `json:"transfers"`
	}{state, transfers})
	return string(data), err
}

func (c *Client) Cancel(id string) error { return c.controller.Cancel(id) }

// One generated directory per copy preserves original filenames, even on
// collisions. Both path components are checked independently before use.
func (c *Client) copyPath(relative string) (string, error) {
	id, name, ok := strings.Cut(relative, "/")
	if !ok || !copyID.MatchString(id) || strings.TrimSpace(name) != name || name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\\\x00") {
		return "", unsafePath
	}
	path := filepath.Join(c.root, "outbox", id, name)
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil || resolved != path {
		return "", unsafePath
	}
	if info, err := os.Lstat(path); err != nil || !info.Mode().IsRegular() {
		return "", unsafePath
	}
	return path, nil
}

func (c *Client) validate(s host.Settings) error {
	ip := net.ParseIP(s.Host)
	if s.Mode != "quick" || ip == nil || !(ip.IsGlobalUnicast() || s.Host == "127.0.0.1") || s.Port < 1 || s.Port > 65535 {
		return errors.New("请选择本机 IP 地址和有效端口。")
	}
	inbox := false
	for _, r := range s.Resources {
		if r.ID == "inbox" {
			if inbox || r.Type != "directory" || !r.AllowUpload || r.AllowDownload || r.Path != filepath.Join(c.root, "inbox") {
				return unsafePath
			}
			if info, err := os.Lstat(r.Path); err != nil || !info.IsDir() {
				return unsafePath
			}
			inbox = true
			continue
		}
		path, err := c.copyPath(strings.TrimPrefix(r.Path, filepath.Join(c.root, "outbox")+string(filepath.Separator)))
		if err != nil || r.Type != "file" || !r.AllowDownload || r.AllowUpload || r.Path != path {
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
	if state.Running || state.Stopping {
		return errors.New("请先停止传输服务。")
	}
	s := state.Settings
	s.Resources = append([]config.Dir(nil), s.Resources...)
	if err := edit(&s); err != nil {
		return err
	}
	if err := c.validate(s); err != nil {
		return err
	}
	return c.controller.Save(s)
}

func (c *Client) Configure(address string, port int32) error {
	return c.update(func(s *host.Settings) error {
		s.Host, s.Port = address, int(port)
		return nil
	})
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
		return unsafePath
	})
	if err != nil {
		return err
	}
	if checked, err := c.copyPath(strings.TrimPrefix(path, filepath.Join(c.root, "outbox")+string(filepath.Separator))); err == nil && checked == path {
		if err := os.Remove(path); err != nil {
			return err
		}
		_ = os.Remove(filepath.Dir(path)) // Only if empty.
	}
	return nil
}

func (c *Client) Start() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.validate(c.controller.State().Settings); err != nil {
		return err
	}
	return c.controller.Start()
}

func (c *Client) Stop() error { return c.controller.Stop() }

func (c *Client) Close() error { return c.controller.Close() }

func (c *Client) Link(id string) (string, error) {
	if id == "inbox" {
		return c.controller.Link(id, "upload")
	}
	return c.controller.Link(id, "download")
}
