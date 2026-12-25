package host

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/fsutil"
	"filetrans-backend/internal/security"
	"filetrans-backend/internal/server"
	"filetrans-backend/internal/store"
	"gopkg.in/yaml.v3"
)

const (
	quick   = "quick"
	service = "server"
)

type Settings struct {
	Mode          string       `json:"mode"`
	Host          string       `json:"host"`
	Port          int          `json:"port"`
	Username      string       `json:"username"`
	Password      string       `json:"password,omitempty"`
	Resources     []config.Dir `json:"resources"`
	GuestPassword string       `json:"guestPassword,omitempty"`
	DisableGuest  bool         `json:"disableGuest,omitempty"`
}

func (c *Controller) inbox(mode string) string {
	name := "inbox"
	if mode == service {
		name = "server-inbox"
	}
	return filepath.Join(filepath.Dir(c.private), name)
}

func (c *Controller) defaults(mode string) *config.Config {
	cfg := config.Default()
	cfg.Server.Host = "127.0.0.1"
	cfg.Accounts.RegistrationEnabled = false
	cfg.Accounts.TOTPEnabled = false
	cfg.Database.Path = filepath.Join(c.private, mode+".db")
	cfg.Auth.Admin.Username = "admin"
	if strconv.IntSize == 32 {
		cfg.Storage.UploadMaxMB, cfg.Storage.UploadMaxFileMB, cfg.Tokens.UploadMaxMB = 2047, 2047, 2047
	}
	cfg.SetResources([]config.Dir{{ID: "inbox", Type: config.ResourceDirectory, Name: "收件箱", Path: c.inbox(mode), AllowUpload: true}})
	return cfg
}

func (c *Controller) bootstrap() string   { return filepath.Join(c.private, "config.yaml") }
func (c *Controller) profilePath() string { return filepath.Join(c.private, "host.yaml") }

func (c *Controller) loadProfiles() {
	c.mode = quick
	c.profiles = map[string]*config.Config{quick: c.defaults(quick), service: c.defaults(service)}
	if _, err := c.recoverHostSave(); err != nil {
		c.blockServiceRecovery(err)
		return
	}
	data, err := os.ReadFile(c.profilePath())
	var p config.HostProfile
	if err == nil && yaml.Unmarshal(data, &p) == nil && c.profiles[p.Mode] != nil && p.Host != "" && p.Port > 0 && p.Port <= 65535 {
		c.mode = p.Mode
		cfg := c.profiles[quick]
		cfg.Server.Host, cfg.Server.Port = p.Host, p.Port
		cfg.SetResources(p.Resources)
	} else if !os.IsNotExist(err) {
		c.profileErr = fmt.Errorf("无法读取 %s。本次只能临时使用快速分享，修复后请重启应用。", c.profilePath())
	}
	// Orphaned settings or a database are a damaged service profile, not a new one.
	for _, file := range []string{"config.yaml", "settings.yaml", "server.db"} {
		if _, err := os.Lstat(filepath.Join(c.private, file)); c.mode == service || !os.IsNotExist(err) {
			c.refreshService()
			return
		}
	}
}

func (c *Controller) refreshService() {
	if err := c.loadService(); err != nil {
		c.mode = quick
		c.serviceErr = fmt.Errorf("无法读取长期服务配置或数据库，已切换到快速分享。请检查 %s 下的 config.yaml、settings.yaml 和 server.db，修复后重启应用。", c.private)
	}
}

func (c *Controller) loadService() error {
	cfg, err := config.Load(c.bootstrap())
	if err != nil {
		return err
	}
	if cfg.Legacy() || cfg.Database.Path != filepath.Join(c.private, "server.db") {
		return errors.New("长期服务需要独立的管理员配置和本机数据库。")
	}
	st, err := store.Open(cfg.Database.Path, cfg.Audit.Retain)
	if err != nil {
		return err
	}
	defer st.DB.Close()
	enabled, err := st.HostGuestEnabled()
	if err != nil {
		return err
	}
	c.profiles[service], c.guest = cfg, enabled
	return nil
}

func (c *Controller) Profile(mode string) (Settings, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if mode == service && (c.serviceErr != nil || c.profileErr != nil) {
		return Settings{}, errors.Join(c.serviceErr, c.profileErr)
	}
	if c.profiles[mode] == nil {
		return Settings{}, errors.New("请选择快速分享或长期服务。")
	}
	return c.profile(mode), nil
}

func (c *Controller) profile(mode string) Settings {
	cfg := c.profiles[mode]
	resources := cfg.Resources()
	if c.run != nil && c.mode == mode {
		resources = c.run.runtime.HostResources()
	}
	return Settings{Mode: mode, Host: cfg.Server.Host, Port: cfg.Server.Port, Username: cfg.Auth.Admin.Username, Resources: resources}
}

func (c *Controller) Save(in Settings) (err error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	defer func() {
		if err != c.serviceErr && err != c.profileErr {
			c.lastErr = err
		} else {
			c.lastErr = nil
		}
	}()
	if c.closed || c.run != nil {
		return errors.New("请先停止服务，再保存设置。")
	}
	if in.Mode == service && c.serviceErr != nil {
		return c.serviceErr
	}
	if in.Mode == service && c.profileErr != nil {
		return c.profileErr
	}
	old := c.profiles[in.Mode]
	if old == nil {
		return errors.New("请选择快速分享或长期服务。")
	}
	endpoint, err := listenEndpoint(in.Host, in.Port)
	if err != nil {
		return err
	}
	resources := slices.Clone(in.Resources)
	for i := range resources {
		d := &resources[i]
		if d.ID == "" {
			id, _, err := security.NewToken()
			if err != nil {
				return err
			}
			d.ID = "r-" + id[:16]
		}
		if d.Type != config.ResourceDirectory && d.Type != config.ResourceFile || d.Type == config.ResourceFile && d.AllowUpload {
			return errors.New("单文件只允许下载，上传请选择目录。")
		}
		if !filepath.IsAbs(d.Path) || !fsutil.ValidResourcePathText(d.Path) {
			return errors.New("请选择本机绝对路径。")
		}
		real, err := filepath.EvalSymlinks(d.Path)
		if err != nil || !fsutil.ValidResourcePathText(real) {
			return fmt.Errorf("无法打开共享路径：%s", d.Path)
		}
		d.Path = real
		if strings.TrimSpace(d.Name) == "" {
			d.Name = filepath.Base(real)
		}
	}
	next := old.Clone()
	next.Server.Host, next.Server.Port = endpoint.Host, endpoint.Port
	next.SetResources(resources)
	if err := server.ValidateHostResources(next, c.bootstrap()); err != nil {
		return err
	}
	if in.Mode == service {
		return c.saveService(in, old, next)
	}
	if c.profileErr == nil {
		if err := config.SaveHostProfile(c.profilePath(), in.Mode, next.Server.Host, next.Server.Port, next.Resources()); err != nil {
			return err
		}
	}
	c.mode, c.profiles[quick] = in.Mode, next
	return nil
}

func (c *Controller) saveService(in Settings, old, next *config.Config) error {
	name := strings.TrimSpace(in.Username)
	if name == "" || len(name) > 128 || strings.EqualFold(name, "guest") {
		return errors.New("请输入管理员用户名，不能使用 guest。")
	}
	if in.DisableGuest && in.GuestPassword != "" {
		return errors.New("停用 guest 时无需设置密码。")
	}
	if in.GuestPassword != "" && !validPassword(in.GuestPassword, 8) {
		return errors.New("guest 密码至少需要 8 个字符，最长 1024 字节。")
	}
	if in.Password != "" || old.Auth.Admin.PasswordHash == "" {
		if !strongPassword(in.Password) || strings.EqualFold(in.Password, name) {
			return errors.New("管理员密码至少需要 12 个字符，包含字母、数字、符号中的至少两类，且不能与用户名相同。")
		}
		hash, err := security.Hash([]byte(in.Password))
		if err != nil {
			return err
		}
		next.Auth.Admin.PasswordHash = hash
	}
	next.Auth.Admin.Username = name
	if _, err := next.NormalizedClone(); err != nil {
		return err
	}
	id, _, err := security.NewToken()
	if err != nil {
		return err
	}
	change := store.HostChange{ID: id, AdminChanged: old.Auth.Admin != next.Auth.Admin,
		ResourceIDs: server.ChangedHostResourceIDs(old, next), DisableGuest: in.DisableGuest}
	if in.GuestPassword != "" {
		change.GuestHash, err = security.Hash([]byte(in.GuestPassword))
		if err != nil {
			return err
		}
	}
	return c.commitService(next, change)
}

func validPassword(value string, minLen int) bool {
	return len(value) <= 1024 && utf8.ValidString(value) && utf8.RuneCountInString(strings.TrimSpace(value)) >= minLen
}

func strongPassword(password string) bool {
	if !validPassword(password, 12) {
		return false
	}
	var letter, number, symbol bool
	for _, r := range password {
		switch {
		case unicode.IsLetter(r):
			letter = true
		case unicode.IsNumber(r):
			number = true
		case unicode.IsPunct(r) || unicode.IsSymbol(r):
			symbol = true
		}
	}
	return letter && number || letter && symbol || number && symbol
}
