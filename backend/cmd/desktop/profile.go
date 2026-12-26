package main

import (
	"errors"
	"net/http"
	"os"
	"path/filepath"

	"filetrans-backend/internal/fsutil"
	"filetrans-backend/internal/host"
	"filetrans-backend/internal/instance"
)

var errBusyProfile = errors.New("数据目录已被使用，请先关闭另一个实例。")

// attach runs before serving requests or under dataMu's exclusive lock. Hold
// the sidecar throughout relocation recovery and the lifetime of this engine.
func (c *control) attach(root string) error {
	if !filepath.IsAbs(root) || !fsutil.ValidResourcePathText(root) {
		return errors.New("请选择有效的数据目录。")
	}
	if err := os.MkdirAll(root, 0700); err != nil {
		return err
	}
	root, err := filepath.EvalSymlinks(root)
	if err != nil {
		return err
	}
	private := filepath.Join(root, "private")
	if err := os.MkdirAll(private, 0700); err != nil {
		return err
	}
	if real, err := filepath.EvalSymlinks(private); err != nil || real != private {
		return errors.New("应用配置目录不能指向其他位置。")
	}
	lock, err := instance.Acquire(filepath.Join(private, "server.db"))
	if err != nil {
		var pathErr *os.PathError
		if errors.As(err, &pathErr) || errors.Is(err, os.ErrPermission) {
			return err
		}
		return errors.Join(errBusyProfile, err)
	}
	if err := prepareStorage(root); err != nil {
		lock.Close()
		return err
	}
	engine, err := host.NewDesk(root)
	if err != nil {
		lock.Close()
		return err
	}
	c.engine, c.lock, c.dataDir = engine, lock, root
	return nil
}

func (c *control) closeEngine() error {
	c.dataMu.RLock()
	defer c.dataMu.RUnlock()
	if c.engine == nil {
		return nil
	}
	return c.engine.Close()
}

func (c *control) detach() {
	c.dataMu.Lock()
	defer c.dataMu.Unlock()
	c.releaseProfile()
}

func (c *control) releaseProfile() {
	c.mu.Lock()
	if c.dropPage != nil {
		clear(c.dropPage.entries)
		c.dropPage.entries = make(map[dropID]*folderDrop)
	}
	c.mu.Unlock()
	if c.engine != nil {
		_ = c.engine.Close()
		_ = c.lock.Close()
		c.engine, c.lock, c.dataDir = nil, nil, ""
	}
}

func (c *control) chooseStorage(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Path    string `json:"path"`
		Migrate bool   `json:"migrate"`
	}
	if !parseBody(w, r, &input) {
		return
	}
	if input.Path == "" {
		reject(w, 400, "请选择数据目录。")
		return
	}
	// Queueing a writer behind Quit would exclude the Cancel and Transfers
	// readers needed for that same drain to complete.
	if !c.dataMu.TryLock() {
		reject(w, 409, "另一项操作还没完成，请稍后重试。")
		return
	}
	defer c.dataMu.Unlock()
	if c.fixedRoot || c.engine != nil && !input.Migrate {
		reject(w, 409, "无法直接切换数据目录。")
		return
	}
	if c.engine != nil {
		if state := c.engine.State(); state.Running || state.Stopping {
			reject(w, 409, "请停止共享后再迁移数据。")
			return
		}
	}
	old := c.dataDir
	c.releaseProfile()
	root, err := c.plan.selectRoot(input.Path, input.Migrate)
	if err == nil {
		err = c.attach(root)
	}
	if err == nil {
		err = c.plan.remember(root)
	}
	if err != nil {
		c.releaseProfile()
		if old != "" {
			if recoverErr := c.attach(old); recoverErr != nil {
				c.plan.Root = ""
				c.plan.Problem = "无法重新打开原数据目录，请检查后重试。"
				err = errors.Join(err, recoverErr)
			}
		}
		reject(w, 409, err.Error())
		return
	}
	c.plan.Root, c.plan.Problem = c.dataDir, ""
	respond(w, 200, map[string]bool{"ok": true})
}
