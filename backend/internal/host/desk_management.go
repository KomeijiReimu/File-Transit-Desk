package host

import (
	"errors"
	"os"
	"path/filepath"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/security"
	"filetrans-backend/internal/server"
	"filetrans-backend/internal/store"
)

type deskGeneration struct {
	profile *config.Config
	id      string
}

// IDs are view bindings, not credentials. A fresh instance (and thus a fresh
// in-memory token sequence) must never accept a previous view's numeric IDs.
func (c *Controller) managementIDLocked() string {
	if c.closed || c.applying || c.run != nil && c.run.stopping {
		return ""
	}
	var id *string
	if c.run != nil {
		id = &c.run.managementID
	} else {
		// Successful saves and reloading the account profile after shutdown
		// replace the config object. Invalidate the stopped view as well.
		if profile := c.profiles[c.mode]; profile != c.management.profile {
			c.management = deskGeneration{profile: profile}
		}
		id = &c.management.id
	}
	if *id == "" {
		*id, _, _ = security.NewToken()
	}
	return *id
}

func (c *Controller) checkManagementLocked(id string, accounts bool) error {
	if id == "" || id != c.managementIDLocked() {
		return errors.New("服务状态已更改，请刷新后重试。")
	}
	if accounts && c.mode != service {
		return errors.New("请先切换到账号登录。")
	}
	if c.run == nil && !accounts {
		return errors.New("请先启动服务。")
	}
	return nil
}

// Hold the controller lock through the operation: stop/replace cannot close
// the live store or switch domains between checking the ID and using it.
func (c *Controller) withDeskAccounts(id string, use func(*store.Store, string) error) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.checkManagementLocked(id, true); err != nil {
		return err
	}
	return c.withDeskAccountsLocked(use)
}

// Callers already hold c.mu and have checked their management ID or settings
// revision. A switch from visitor access must never query the visitor DB.
func (c *Controller) withDeskAccountsLocked(use func(*store.Store, string) error) error {
	cfg := c.profiles[service]
	if c.profileErr != nil || c.serviceErr != nil || cfg.Auth.Admin.PasswordHash == "" {
		return errors.New("请先检查并保存账号登录设置。")
	}
	if c.run != nil && c.mode == service {
		return use(c.run.store, cfg.Auth.Admin.Username)
	}
	invalid := errors.New("无法打开已保存的账号库，请检查数据目录。")
	path := filepath.Join(c.private, "server.db")
	if real, err := filepath.EvalSymlinks(c.private); err != nil || real != c.private || cfg.Database.Path != path {
		return invalid
	}
	for _, name := range []string{c.bootstrap(), filepath.Join(c.private, "settings.yaml"), path} {
		if fi, err := os.Lstat(name); err != nil || !fi.Mode().IsRegular() || fi.Size() == 0 {
			return invalid
		}
	}
	st, err := store.OpenDeskAccounts(path, cfg.Audit.Retain)
	if err != nil {
		return invalid
	}
	defer st.DB.Close()
	return use(st, cfg.Auth.Admin.Username)
}

func (c *Controller) DeskAccounts(id string, page int) (out server.DeskAccountPage, err error) {
	err = c.withDeskAccounts(id, func(st *store.Store, _ string) error {
		var err error
		out, err = server.DeskAccounts(st, page)
		return err
	})
	return out, err
}

func (c *Controller) DeskAccount(id string, in server.DeskAccountChange) error {
	return c.withDeskAccounts(id, func(st *store.Store, admin string) error {
		if c.run != nil {
			return c.run.runtime.DeskChangeAccount(in)
		}
		return server.DeskChangeAccount(st, admin, in)
	})
}

func (c *Controller) DeskActivity(id string) (server.DeskActivity, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.checkManagementLocked(id, false); err != nil {
		return server.DeskActivity{}, err
	}
	return c.run.runtime.DeskActivity()
}

func (c *Controller) checkMessagesLocked(id string) error {
	if err := c.checkManagementLocked(id, false); err != nil {
		return err
	}
	if c.mode != service && (!c.desk || c.disk.Visitor == nil || !c.disk.Visitor.Chat) {
		return errors.New("请先在访问方式中允许访客发送消息。")
	}
	return nil
}

func (c *Controller) DeskMessages(id string) ([]server.DeskMessage, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.checkMessagesLocked(id); err != nil {
		return nil, err
	}
	return c.run.runtime.DeskMessages()
}

func (c *Controller) DeskSend(id, body string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.checkMessagesLocked(id); err != nil {
		return err
	}
	return c.run.runtime.DeskSend(body)
}

func (c *Controller) DeskLinks(id string) ([]server.DeskLink, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.checkManagementLocked(id, false); err != nil {
		return nil, err
	}
	return c.run.runtime.DeskLinks()
}

func (c *Controller) DeskRevoke(id string, linkID int64) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.checkManagementLocked(id, false); err != nil {
		return err
	}
	return c.run.runtime.DeskRevoke(linkID)
}
