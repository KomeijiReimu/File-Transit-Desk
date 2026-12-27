package host

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/fsutil"
	"filetrans-backend/internal/security"
	"filetrans-backend/internal/server"
	"filetrans-backend/internal/store"
	"github.com/pquerna/otp/totp"
)

const (
	quick   = "quick"
	service = "server"
)

type Settings struct {
	Revision                     string       `json:"revision,omitempty" yaml:"-"`
	RegistrationEnabled          bool         `json:"registrationEnabled"`
	RegistrationApprovalRequired bool         `json:"registrationApprovalRequired"`
	TOTPEnabled                  bool         `json:"totpEnabled"`
	TOTPConfigured               bool         `json:"totpConfigured"`
	TOTPSecret                   string       `json:"-" yaml:"-"`
	TOTPCode                     string       `json:"-" yaml:"-"`
	RemoteAdmin                  bool         `json:"remoteAdmin"`
	VisitorChat                  bool         `json:"visitorChat,omitempty"`
	Mode                         string       `json:"mode"`
	Access                       string       `json:"access"`
	AccessPassword               string       `json:"accessPassword,omitempty"`
	AutoHost                     bool         `json:"autoHost"`
	UploadMaxMB                  int          `json:"uploadMaxMB"`
	UploadMaxFileMB              int          `json:"uploadMaxFileMB"`
	Host                         string       `json:"host"`
	Port                         int          `json:"port"`
	Username                     string       `json:"username"`
	Password                     string       `json:"password,omitempty"`
	Resources                    []config.Dir `json:"resources"`
	GuestPassword                string       `json:"guestPassword,omitempty"`
	DisableGuest                 bool         `json:"disableGuest,omitempty"`
}

func (s Settings) accountPolicy() config.AccountPolicy {
	return config.AccountPolicy{RegistrationEnabled: s.RegistrationEnabled,
		RegistrationApprovalRequired: s.RegistrationApprovalRequired, TOTPEnabled: s.TOTPEnabled}
}

func (c *Controller) adminConfigured() bool {
	return !c.disk.AdminLocalOnly && c.profiles[service].Auth.Admin.PasswordHash != ""
}

func (c *Controller) remoteAdmin() bool {
	if c.disk.RemoteAdmin != nil {
		return *c.disk.RemoteAdmin
	}
	// An existing pre-policy account service was remotely managed. A new
	// one only enables remote administration by explicit opt-in.
	return !c.desk || c.adminConfigured()
}

func (c *Controller) inbox(mode string) string {
	name := "inbox"
	if mode == service {
		name = "server-inbox"
	} else if c.desk {
		name = "desk-inbox"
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
	c.disk = config.HostProfile{Mode: quick, Host: "127.0.0.1", Port: c.profiles[quick].Server.Port, Resources: []config.Dir{}}
	if !c.desk {
		c.disk.Resources = c.profiles[quick].Resources()
	}
	if _, err := c.recoverHostSave(); err != nil {
		c.blockServiceRecovery(err)
		return
	}
	p, err := config.LoadHostProfile(c.profilePath())
	if err == nil {
		c.mode, c.disk = p.Mode, p
		if c.desk && p.TokenOnly {
			c.mode = service
		}
		cfg := c.profiles[quick]
		if !c.desk {
			cfg.Server.Host, cfg.Server.Port = p.Host, p.Port
			cfg.SetResources(p.Resources)
		} else if v := p.Visitor; v != nil {
			cfg.Server.Host, cfg.Server.Port = v.Host, v.Port
			cfg.Storage.UploadMaxMB, cfg.Storage.UploadMaxFileMB = v.UploadMaxMB, v.UploadMaxFileMB
			cfg.SetResources(v.Resources)
			if err := server.ValidateHostPaused(cfg.Resources(), v.Paused); err != nil {
				c.profileErr = err
			}
		}
	} else if !os.IsNotExist(err) {
		c.profileErr = fmt.Errorf("无法读取 %s。请修复设置后重启应用。", c.profilePath())
	}
	// Orphaned settings or a database are a damaged service profile, not a new one.
	for _, file := range []string{"config.yaml", "settings.yaml", "settings.yaml.bak", "server.db", "server.db-wal", "server.db-shm", "server.db-journal"} {
		if _, err := os.Lstat(filepath.Join(c.private, file)); c.mode == service || c.disk.AdminLocalOnly || c.disk.ServiceAutoHost || len(c.disk.ServicePaused) != 0 || !os.IsNotExist(err) {
			if c.desk && c.disk.Visitor == nil {
				c.mode = service
			}
			c.refreshService()
			break
		}
	}
	if c.desk {
		host := lanHost()
		for mode, cfg := range c.profiles {
			if c.autoHost(mode) {
				cfg.Server.Host = host
			}
		}
	}
}

func (c *Controller) refreshService() {
	if err := c.loadService(); err != nil {
		if !c.desk {
			c.mode = quick
		}
		c.serviceErr = fmt.Errorf("无法读取账号设置或数据库。请检查 %s 下的 config.yaml、settings.yaml 和 server.db，修复后重启应用。", c.private)
	}
}

func (c *Controller) loadService() error {
	for _, file := range []string{"config.yaml", "settings.yaml", "server.db"} {
		if fi, err := os.Lstat(filepath.Join(c.private, file)); err != nil || !fi.Mode().IsRegular() || fi.Size() == 0 {
			return config.ErrInvalidConfig
		}
	}
	cfg, err := config.Load(c.bootstrap())
	if err != nil {
		return err
	}
	if cfg.Legacy() || cfg.Database.Path != filepath.Join(c.private, "server.db") {
		return errors.New("账号登录需要独立的管理员配置和本机数据库。")
	}
	if err := server.ValidateHostPaused(cfg.Resources(), c.disk.ServicePaused); err != nil {
		return err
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
	if (c.desk || mode == service) && (c.serviceErr != nil || c.profileErr != nil) {
		return Settings{}, errors.Join(c.serviceErr, c.profileErr)
	}
	if c.profiles[mode] == nil {
		return Settings{}, errors.New("请选择访问方式。")
	}
	return c.profile(mode), nil
}

func (c *Controller) profile(mode string) Settings {
	out, _ := c.profileSnapshot(mode)
	return out
}

func (c *Controller) profileSnapshot(mode string) (Settings, bool) {
	cfg := c.profiles[mode]
	guest := c.guest
	resources := cfg.Resources()
	policy, configured := cfg.Accounts, cfg.Auth.TOTPSecret != ""
	total, file := cfg.Storage.UploadMaxMB, cfg.Storage.UploadMaxFileMB
	if c.run != nil && c.mode == mode {
		resources, total, file, policy, configured = c.run.runtime.HostResourceSnapshot()
		if mode == service && !c.run.stopping {
			if enabled, err := c.run.store.HostGuestEnabled(); err == nil {
				guest = enabled
			}
		}
	}
	out := Settings{Mode: mode, Host: cfg.Server.Host, Port: cfg.Server.Port, Username: cfg.Auth.Admin.Username, Resources: resources,
		AutoHost: c.autoHost(mode), UploadMaxMB: total, UploadMaxFileMB: file}
	if mode == service {
		out.Access = "accounts"
		out.RegistrationEnabled = policy.RegistrationEnabled
		out.RegistrationApprovalRequired = policy.RegistrationApprovalRequired
		out.TOTPEnabled, out.TOTPConfigured = policy.TOTPEnabled, configured
		out.RemoteAdmin = c.remoteAdmin()
		// Config.Resources already detached active selections. Paused entries
		// belong to the host profile and need the same snapshot isolation.
		out.Resources = append(out.Resources, config.CloneDirs(c.disk.ServicePaused)...)
	} else if c.desk {
		out.Access = "open"
		if v := c.disk.Visitor; v != nil {
			out.Access = v.Access
			out.VisitorChat = v.Chat
			out.Resources = append(out.Resources, v.Paused...)
		}
	}
	if c.desk {
		// Only hash the password-free output, never the input draft or disk
		// profile. The generation invalidates drafts across restarts and moves.
		data, _ := json.Marshal(struct {
			Settings                                      Settings
			Generation                                    string
			AdminConfigured, AdminLocalOnly, GuestEnabled bool
		}{out, c.managementIDLocked(), c.adminConfigured(), c.disk.AdminLocalOnly, guest})
		sum := sha256.Sum256(data)
		out.Revision = hex.EncodeToString(sum[:])
	}
	return out, guest
}

var errSettingsChanged = errors.New("设置已更改。请重新打开设置，确认最新内容后再保存。")

func (c *Controller) Save(in Settings) error { return c.apply(in, false, nil) }

// Apply validates the proposed settings before retiring an idle runtime. A
// visitor restart drops the whole in-memory identity and capability store.
func (c *Controller) Apply(in Settings) error { return c.apply(in, true, nil) }

type ResourceAddition struct {
	InputPath string `json:"inputPath"`
	Path      string `json:"path"`
	ID        string `json:"id"`
}

// ApplyWithAdditions reports only IDs assigned by this successful apply, even
// when another edit replaces the resources before the caller refreshes state.
func (c *Controller) ApplyWithAdditions(in Settings) ([]ResourceAddition, error) {
	var added []ResourceAddition
	if err := c.apply(in, true, &added); err != nil {
		return nil, err
	}
	return added, nil
}

func (c *Controller) apply(in Settings, restart bool, added *[]ResourceAddition) (err error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	defer func() {
		if err != c.serviceErr && err != c.profileErr {
			c.lastErr = err
		} else {
			c.lastErr = nil
		}
	}()
	if c.closed || c.applying || c.run != nil && (!restart || c.run.stopping) {
		return errors.New("请先停止服务，再保存设置。")
	}
	if (c.desk || in.Mode == service) && c.serviceErr != nil {
		return c.serviceErr
	}
	if (c.desk || in.Mode == service) && c.profileErr != nil {
		return c.profileErr
	}
	if c.profiles[in.Mode] == nil {
		return errors.New("请选择访问方式。")
	}
	before := c.profile(c.mode)
	target := before
	if in.Mode != c.mode {
		target = c.profile(in.Mode)
	}
	if in.Revision != "" && in.Revision != target.Revision {
		return errSettingsChanged
	}
	if err := c.validateTOTP(&in, target); err != nil {
		return err
	}
	if err := c.validateAccess(in); err != nil {
		return err
	}
	if c.desk && in.AutoHost {
		in.Host = lanHost()
	}
	endpoint, err := listenEndpoint(in.Host, in.Port)
	if err != nil {
		return err
	}
	requested, addedKeys, err := resolveResourceAccess(target, in)
	if err != nil {
		return err
	}
	resources, paused, err := splitResources(target.Resources, requested)
	if err != nil {
		return err
	}
	if len(paused) != 0 && !c.desk && in.Mode == quick {
		return errors.New("请在控制中心暂停共享。")
	}
	savedPaths := make(map[string]string, len(target.Resources))
	for _, saved := range target.Resources {
		savedPaths[saved.ID] = saved.Path
	}
	for i := range resources {
		d := &resources[i]
		unchangedPath := d.ID != "" && savedPaths[d.ID] == d.Path
		newID := d.ID == ""
		if newID {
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
		// Only a new or explicitly changed selection may follow an alias.
		// Re-resolving a saved canonical path must not silently retarget it.
		if unchangedPath && real != d.Path {
			return errors.New("共享路径已改变，请重新选择。")
		}
		if newID && added != nil {
			*added = append(*added, ResourceAddition{InputPath: d.Path, Path: real, ID: d.ID})
		}
		d.Path = real
		if strings.TrimSpace(d.Name) == "" {
			d.Name = filepath.Base(real)
		}
	}
	next := c.profiles[in.Mode].Clone()
	next.SetResources(resources)
	if err := server.ValidateHostResources(next, c.bootstrap()); err != nil {
		return err
	}
	if err := server.ValidateHostPaused(next.Resources(), paused); err != nil {
		return err
	}
	if err := c.validateNewMembersLocked(addedKeys); err != nil {
		return err
	}
	running := c.run != nil
	if running {
		if in.Mode == service && len(paused) != 0 {
			// Web edits can replace the layered YAML without updating the
			// controller's original document. Check the same source that will
			// be reloaded on stop, without publishing either staged copy.
			preview := next
			if before.Mode == service {
				preview, err = config.Load(c.bootstrap())
				if err != nil {
					return err
				}
				preview.SetResources(resources)
			}
			profile := c.disk
			if err := profile.SetServicePaused(preview, paused); err != nil {
				return err
			}
		}
		// Filesystem validation may take time. Check again immediately before
		// draining; stopForApply also catches writes finishing during drain.
		if in.Revision != "" && c.profile(in.Mode).Revision != in.Revision {
			return errSettingsChanged
		}
		if handled, err := c.applyVisitorResources(before, in, next, paused); handled {
			return err
		}
		if err := c.stopForApply(before); err != nil {
			return err
		}
		// An account could have been disabled from the web while draining.
		if before.Mode == service {
			if err := c.validateNewMembersLocked(addedKeys); err != nil {
				return err
			}
		}
		// Account settings can also be edited from the web. Use the freshly
		// reloaded layered baseline so unrelated changes survive this save.
		next = c.profiles[in.Mode].Clone()
		next.SetResources(resources)
	}
	next.Server.Host, next.Server.Port = endpoint.Host, endpoint.Port
	if c.desk {
		next.Storage.UploadMaxMB, next.Storage.UploadMaxFileMB = in.UploadMaxMB, in.UploadMaxFileMB
	}
	if in.Mode == service {
		if err := c.saveService(in, c.profiles[service], next, paused); err != nil {
			return err
		}
	} else if err := c.saveQuick(in, next, paused); err != nil {
		return err
	}
	if running {
		if err := c.startLocked(c.mode); err != nil {
			return fmt.Errorf("设置已保存，但服务未启动：%w", err)
		}
	}
	return nil
}

// Validate the draft before draining the service. Only the local desk can
// supply credentials, and only an existing key may be enabled without proof.
func (c *Controller) validateTOTP(in *Settings, target Settings) error {
	pairing := in.TOTPSecret != "" || in.TOTPCode != ""
	if in.Mode != service && (pairing || in.TOTPEnabled || in.TOTPConfigured) || !c.desk && pairing {
		return errors.New("请在控制中心的账号登录设置中配对动态码。")
	}
	if !c.desk || in.Mode != service {
		return nil
	}
	if in.TOTPConfigured && !target.TOTPConfigured {
		return errSettingsChanged
	}
	if !pairing {
		if in.TOTPEnabled && !target.TOTPConfigured {
			return errors.New("请先配对验证器，再启用动态码登录。")
		}
		return nil
	}
	if !in.TOTPEnabled {
		return errors.New("请先开启动态码登录。")
	}
	secret, err := config.PairingSecret(in.TOTPSecret)
	if err != nil {
		return err
	}
	if len(in.TOTPCode) != 6 || strings.Trim(in.TOTPCode, "0123456789") != "" || !totp.Validate(in.TOTPCode, secret, time.Now()) {
		return errors.New("动态码无效，请输入验证器当前显示的 6 位数字。")
	}
	in.TOTPSecret, in.TOTPCode = secret, ""
	return nil
}

func (c *Controller) validateAccess(in Settings) error {
	if c.desk {
		if err := config.ValidateHostLimits(in.UploadMaxMB, in.UploadMaxFileMB); err != nil {
			return err
		}
	}
	if in.Mode == quick {
		if !c.desk && in.Access == "" && in.AccessPassword == "" {
			return nil
		}
		if !c.desk || in.Password != "" || in.GuestPassword != "" || in.DisableGuest {
			return errors.New("请在账号登录设置中修改账号密码。")
		}
		switch in.Access {
		case "open":
			if in.AccessPassword != "" {
				return errors.New("要设置访问密码，请选择「访问密码」。")
			}
		case "password":
			if in.AccessPassword == "" && c.disk.Visitor != nil && c.disk.Visitor.Access == "password" {
				return nil
			}
			if !validPassword(in.AccessPassword) {
				return errors.New("请输入访问密码，最长 1024 字节。")
			}
		default:
			return errors.New("请选择访问方式。")
		}
		return nil
	}
	if in.AccessPassword != "" || in.Access != "accounts" && (c.desk || in.Access != "") {
		return errors.New("请选择账号登录。")
	}
	name := strings.TrimSpace(in.Username)
	if name == "" || len(name) > 128 || strings.EqualFold(name, "guest") {
		return errors.New("请输入管理员账号，不能使用 guest，且不能超过 128 字节。")
	}
	if in.DisableGuest && in.GuestPassword != "" {
		return errors.New("停用访客账号时无需设置密码。")
	}
	if in.GuestPassword != "" && !validPassword(in.GuestPassword) {
		return errors.New("访客密码不能为空，且不能超过 1024 字节。")
	}
	if in.Password == "" && (!c.desk || in.RemoteAdmin) && !c.adminConfigured() {
		return errors.New("请先设置管理员密码。")
	}
	if in.Password != "" && !validPassword(in.Password) {
		return errors.New("请输入管理员密码，最长 1024 字节。")
	}
	// Reject known collisions before draining the account service. Registration
	// may still finish during drain, so the save transaction rechecks the name.
	if c.run != nil && c.mode == service && name != c.profiles[service].Auth.Admin.Username {
		return c.run.store.CheckHostAdminName(name)
	}
	return nil
}

func (c *Controller) saveService(in Settings, old, next *config.Config, paused []config.Dir) error {
	if c.desk {
		next.Accounts = in.accountPolicy()
		if in.TOTPSecret != "" {
			next.Auth.TOTPSecret = in.TOTPSecret
			next.Auth.DevAllowFixedCode = false
		}
	}
	password := in.Password
	localOnly := c.disk.AdminLocalOnly
	if password != "" {
		localOnly = false
	} else if c.desk && !in.RemoteAdmin && old.Auth.Admin.PasswordHash == "" {
		// The layered bootstrap requires a hash even when web administration
		// is off. Never attach the generated secret to settings or responses.
		var err error
		password, _, err = security.NewToken()
		if err != nil {
			return err
		}
		localOnly = true
	}
	if password != "" {
		hash, err := security.Hash([]byte(password))
		if err != nil {
			return err
		}
		next.Auth.Admin.PasswordHash = hash
	}
	next.Auth.Admin.Username = strings.TrimSpace(in.Username)
	if _, err := next.NormalizedClone(); err != nil {
		return err
	}
	id, _, err := security.NewToken()
	if err != nil {
		return err
	}
	// Revoke at save time even if the service never starts disabled. On
	// re-enable, also clear any grants left by an older version.
	change := store.HostChange{
		ID:                 id,
		AdminChanged:       old.Auth.Admin != next.Auth.Admin,
		RemoteAdminChanged: c.desk && c.remoteAdmin() != in.RemoteAdmin,
		TOTPChanged:        old.Accounts.TOTPEnabled != next.Accounts.TOTPEnabled || old.Auth.TOTPSecret != next.Auth.TOTPSecret,
		ResourceIDs:        server.ChangedHostResourceIDs(old, next),
		DisableGuest:       in.DisableGuest,
	}
	// Older profiles can already have a colliding name. They must still be
	// able to change the password, disable web administration or edit shares.
	if old.Auth.Admin.Username != next.Auth.Admin.Username {
		change.NewAdminUsername = next.Auth.Admin.Username
	}
	if in.GuestPassword != "" {
		change.GuestHash, err = security.Hash([]byte(in.GuestPassword))
		if err != nil {
			return err
		}
	}
	previous := c.disk
	c.disk.AdminLocalOnly = localOnly
	if c.desk {
		// Keep the bool separate so the pointer never retains the input
		// settings (which may contain plaintext credentials).
		remote := in.RemoteAdmin
		c.disk.RemoteAdmin = &remote
	}
	c.disk.Mode, c.disk.ServiceAutoHost, c.disk.TokenOnly = service, in.AutoHost, false
	if err := c.disk.SetServicePaused(next, paused); err != nil {
		c.disk = previous
		return err
	}
	if err := c.commitService(next, change); err != nil {
		c.disk = previous
		return err
	}
	return nil
}

func validPassword(value string) bool {
	return len(value) <= 1024 && utf8.ValidString(value) && strings.TrimSpace(value) != ""
}
