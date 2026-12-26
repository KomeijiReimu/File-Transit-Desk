package server

import (
	"errors"
	"math"
	"net/url"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/fsutil"
	"filetrans-backend/internal/security"
	"filetrans-backend/internal/store"
	"github.com/gofiber/fiber/v2"
)

// QuickGuard is installed before all account, session and administration routes.
// Fiber routes are case-insensitive and accept a trailing slash by default.
func QuickGuard(c *fiber.Ctx) error {
	path := strings.TrimSuffix(strings.ToLower(c.Path()), "/")
	switch path {
	case "/api/health", "/api/health/live", "/api/health/ready":
		return c.Next()
	}
	if strings.HasPrefix(path, "/t/") || strings.HasPrefix(path, "/share/") || strings.HasPrefix(path, "/assets/") || path == "/appearance.js" || path == "/workbench-mark.svg" || path == "/relay-prism.svg" {
		return c.Next()
	}
	return fiber.ErrNotFound
}

// Apply the same host-only boundary to native saves and web resource edits.
func (s *Server) validateHostProtectedPath(resource config.Dir) error {
	if s.hostPrivateDir == "" {
		return nil
	}
	denied := newCodedAPIError(fiber.StatusForbidden, "resource_path_protected", "不能共享系统目录、应用配置或包含这些文件的目录。")
	path, err := fsutil.Canonical(resource.Path)
	if err != nil || filepath.Dir(path) == path || hostSystemPath(path) {
		return denied
	}
	if inside, err := fsutil.IsInside(s.hostPrivateDir, path); err != nil || inside {
		return denied
	}
	if contains, err := fsutil.IsInside(path, s.hostPrivateDir); err != nil || contains {
		return denied
	}
	// Canonical names do not detect hard links. In quick mode the runtime's
	// own database is ephemeral, but the persistent database is still private.
	if resource.Type == config.ResourceFile {
		for _, name := range []string{
			"host.yaml", "server.db", "server.db-wal", "server.db-shm", "server.db-journal",
			".host-pending.json", ".host-rollback/config.yaml", ".host-rollback/settings.yaml",
			".host-rollback/settings.yaml.bak", ".host-rollback/host.yaml",
		} {
			private := filepath.Join(s.hostPrivateDir, name)
			if same, err := fsutil.SamePath(path, private); err != nil || same {
				return denied
			}
		}
	}
	return nil
}

func hostSystemPath(path string) bool {
	if runtime.GOOS == "windows" {
		volume := filepath.VolumeName(path)
		if strings.HasPrefix(volume, `\\`) {
			return true // Network and device namespaces are not local files.
		}
		path = strings.ToLower(filepath.ToSlash(strings.TrimPrefix(path, volume)))
	}
	top, _, _ := strings.Cut(strings.TrimPrefix(path, "/"), "/")
	switch top {
	case "windows", "program files", "program files (x86)", "programdata", "system volume information", "$recycle.bin",
		"etc", "proc", "dev", "sys", "boot", "bin", "sbin", "lib", "lib64", "usr", "run", "root", "System", "Library",
		"system", "vendor", "apex", "odm", "product", "sysroot":
		return true
	}
	for _, dir := range []string{"/private/etc", "/private/var/db", "/var/lib", "/var/run", "/var/log", "/data/system", "/data/misc"} {
		if path == dir || strings.HasPrefix(path, dir+"/") {
			return true
		}
	}
	return path == "/var" || path == "/private" || path == "/data" || path == "/home" || path == "/Users"
}

func ValidateHostResources(cfg *config.Config, bootstrap string) error {
	s := &Server{configPath: bootstrap, hostPrivateDir: filepath.Dir(bootstrap)}
	seen := make(map[string]bool)
	for _, d := range cfg.Resources() {
		if !validAPIResourceID(d.ID) || seen[d.ID] {
			return errors.New("资源 ID 无效或重复。")
		}
		seen[d.ID] = true
		if !filepath.IsAbs(d.Path) || d.Type != config.ResourceDirectory && d.Type != config.ResourceFile || d.Type == config.ResourceFile && d.AllowUpload {
			return errors.New("请选择本机目录或只供下载的普通文件。")
		}
		if !d.AllowUpload && !d.AllowDownload {
			return errors.New("请至少允许上传或下载。")
		}
		if err := s.validateProtectedResourcePath(cfg, d); err != nil {
			return err
		}
		if real, err := filepath.EvalSymlinks(d.Path); err != nil || real != d.Path {
			return errors.New("共享路径已改变，请重新选择。")
		}
		if err := validateResourcePath(d); err != nil {
			return err
		}
	}
	return validateAccessOverlap(cfg.Resources())
}

func ChangedHostResourceIDs(old, next *config.Config) []string {
	return changedResourceIDs(old.Resources(), next.Resources())
}

func (r *Runtime) HostActive() int {
	transfers := r.server.transfers
	transfers.mu.RLock()
	defer transfers.mu.RUnlock()
	// A permit spans the whole request, including multipart headers, gaps
	// between parts and cleanup. A lease alone never acquires a permit.
	active := len(transfers.permits)
	for _, record := range transfers.records {
		if (record.Status == transferActive || record.Status == transferCanceling) && transfers.permits[record.PermitID] == nil {
			active++
		}
	}
	return active
}

func (r *Runtime) HostResources() []config.Dir { return r.server.cfg().Resources() }

// HostResourceSnapshot reads from one published configuration so a concurrent
// web edit cannot produce a mixed revision. Never return the TOTP secret.
func (r *Runtime) HostResourceSnapshot() ([]config.Dir, int, int, config.AccountPolicy, bool) {
	cfg := r.server.cfg()
	return cfg.Resources(), cfg.Storage.UploadMaxMB, cfg.Storage.UploadMaxFileMB, cfg.Accounts, cfg.Auth.TOTPSecret != ""
}

func (r *Runtime) HostUploadLimits() (totalMB, fileMB int) {
	storage := r.server.cfg().Storage
	return storage.UploadMaxMB, storage.UploadMaxFileMB
}

// HostTransfer deliberately excludes request, client and authorization details.
type HostTransfer struct {
	ID          string `json:"id"`
	FileName    string `json:"fileName"`
	Direction   string `json:"direction"`
	Bytes       int64  `json:"bytes"`
	Total       int64  `json:"total"`
	BestEffort  bool   `json:"bestEffort,omitempty"`
	AverageBps  int64  `json:"averageBps,omitempty"`
	Cancellable bool   `json:"cancellable"`
}

// A display handle identifies one waiting interval, not a permission or an
// upload credential. Allocate it lazily only when a host requests the list.
var hostUploadWaitSequence atomic.Uint64

func (r *Runtime) HostTransfers() []HostTransfer {
	items := r.server.transfers.hostSnapshot()
	slices.SortFunc(items, func(a, b HostTransfer) int { return strings.Compare(a.ID, b.ID) })
	return items
}

func (r *transferRegistry) hostSnapshot() []HostTransfer {
	r.purgeExpiredRecords()
	r.mu.Lock()
	defer r.mu.Unlock()
	items := make([]HostTransfer, 0, len(r.permits))
	seen := make(map[string]bool, len(r.permits))
	now := time.Now()
	for _, rec := range r.records {
		if rec.Status != transferActive && rec.Status != transferCanceling {
			continue
		}
		cancellable := rec.Cancelable && rec.Status == transferActive
		if p := r.permits[rec.PermitID]; p != nil {
			if seen[p.ID] {
				continue
			}
			seen[p.ID] = true
			cancellable = cancellable && !p.canceling && !p.published
		}
		item := HostTransfer{ID: rec.ID, FileName: rec.FileName, Direction: rec.Type, Bytes: rec.TransferredBytes, Total: rec.TotalBytes, BestEffort: rec.BestEffort, Cancellable: cancellable}
		// A single fast buffer, a stalled stream and sendfile downloads are
		// not reliable rate samples. Hide the estimate rather than invent one.
		if !rec.BestEffort && rec.Status == transferActive && rec.TransferredBytes > 0 &&
			rec.UpdatedAt.Sub(rec.StartedAt) >= time.Second && now.Sub(rec.UpdatedAt) <= 3*time.Second {
			item.AverageBps = rec.AverageSpeedBps
		}
		items = append(items, item)
	}
	for _, p := range r.permits {
		if seen[p.ID] {
			continue
		}
		if p.waitID == "" {
			p.waitID = "upload-wait-" + strconv.FormatUint(hostUploadWaitSequence.Add(1), 10)
		}
		name := "等待上传数据"
		if p.published {
			name = "正在确认上传结果"
		} else if p.canceling {
			name = "正在取消上传"
		}
		items = append(items, HostTransfer{ID: p.waitID, FileName: name, Direction: "upload", Total: -1, Cancellable: p.cancel != nil && !p.canceling && !p.published})
	}
	return items
}

func (r *Runtime) HostCancel(id string) bool { return r.server.cancelActiveTransfer(id) }

// HostLink issues an ordinary short-lived public token. This entry point never
// accepts a relative path, a directory listing, or an account session.
func (r *Runtime) HostLink(expected config.Dir, kind string) (string, error) {
	return r.HostLinkWithLimits(expected, kind, 0, 0)
}

// Zero keeps the configured TTL and unlimited uses. Unlike the web API,
// reject a requested lifetime above policy instead of silently shortening it.
func (r *Runtime) HostLinkWithLimits(expected config.Dir, kind string, minutes, uses int) (string, error) {
	s := r.server
	cfg := s.cfg()
	if minutes < 0 || int64(minutes) > math.MaxInt64/int64(time.Minute) ||
		cfg.Tokens.MaxTTLSeconds > 0 && int64(minutes) > cfg.Tokens.MaxTTLSeconds/60 ||
		minutes == 0 && cfg.Tokens.DefaultTTLSeconds > math.MaxInt64/int64(time.Second) {
		return "", errors.New("分享有效期超出允许范围。")
	}
	// The desktop bridge and public token information use JSON numbers.
	if uses < 0 || int64(uses) > 1<<53-1 {
		return "", errors.New("分享次数超出允许范围。")
	}
	dir, ok := cfg.Dir(expected.ID)
	if !ok || !config.SameDir(dir, expected) {
		return "", errors.New("共享内容已更改，请重新选择。")
	}
	if dir.AccountAccess != nil {
		return "", errors.New("已限制访问账号，不能创建公开链接。")
	}
	if !(kind == "download" && dir.Type == config.ResourceFile && dir.AllowDownload ||
		kind == "upload" && dir.Type == config.ResourceDirectory && dir.AllowUpload) {
		return "", errors.New("只能为可下载的单文件或可上传的目录创建链接。")
	}
	if err := s.validateProtectedResourcePath(cfg, dir); err != nil {
		return "", err
	}
	if err := validateResourcePathWithHook(dir, s.beforeResourceFileOpen); err != nil {
		return "", err
	}
	if real, err := filepath.EvalSymlinks(dir.Path); err != nil || real != dir.Path {
		return "", errors.New("共享路径已改变，请重新选择。")
	}
	plain, hash, err := security.NewToken()
	if err != nil {
		return "", err
	}
	token := &store.Token{Hash: hash, Type: kind, DirID: dir.ID, ResourceFingerprint: resourceAuthorizationFingerprint(dir),
		MaxUses: uses, ExpiresAt: tokenExpiry(cfg, tokenRequest{TTLMinutes: int64(minutes)})}
	if err := s.insertPublicToken(cfg, token); err != nil {
		if errors.Is(err, fiber.ErrForbidden) {
			return "", errors.New("共享内容已更改，请重新选择。")
		}
		return "", err
	}
	s.criticalAudit("token_create", "127.0.0.1", "本机创建"+tokenTypeLabel(kind)+"链接")
	return "/share/" + url.PathEscape(plain), nil
}
