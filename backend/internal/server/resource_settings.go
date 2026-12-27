package server

import (
	"errors"
	"fmt"
	"log"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/fsutil"
	"filetrans-backend/internal/security"

	"github.com/gofiber/fiber/v2"
)

type dirDTO struct {
	AccountAccess   *config.AccountAccess `json:"accountAccess,omitempty"`
	ResourceVersion string                `json:"resourceVersion,omitempty"`
	ID              string                `json:"id"`
	Name            string                `json:"name"`
	Type            string                `json:"type"`
	Root            string                `json:"root,omitempty"`
	AllowDownload   bool                  `json:"allowDownload"`
	AllowUpload     bool                  `json:"allowUpload"`
	CanDownload     bool                  `json:"canDownload"`
	CanUpload       bool                  `json:"canUpload"`
}

type safeConfigDTO struct {
	Accounts  config.AccountPolicy `json:"accounts"`
	Resources []dirDTO             `json:"resources"`
	Storage   struct {
		UploadMaxMB                         int      `json:"uploadMaxMB"`
		UploadMaxFileMB                     int      `json:"uploadMaxFileMB"`
		UploadMaxFiles                      int      `json:"uploadMaxFiles"`
		AllowedExtensions                   []string `json:"allowedExtensions"`
		BlockedExtensions                   []string `json:"blockedExtensions"`
		DirectoryListScanLimit              int      `json:"directoryListScanLimit"`
		DirectoryListMaxPageSize            int      `json:"directoryListMaxPageSize"`
		UploadTempCleanupMaxEntries         int      `json:"uploadTempCleanupMaxEntries"`
		UploadTempCleanupMaxDurationSeconds int      `json:"uploadTempCleanupMaxDurationSeconds"`
	} `json:"storage"`
	FilePicker struct {
		MaxScanEntries int `json:"maxScanEntries"`
		MaxPageSize    int `json:"maxPageSize"`
	} `json:"filePicker"`
	Tokens struct {
		DefaultTTLSeconds int64 `json:"defaultTTLSeconds"`
		MaxTTLSeconds     int64 `json:"maxTTLSeconds"`
		UploadMaxMB       int   `json:"uploadMaxMB"`
	} `json:"tokens"`
	Downloads struct {
		LeaseTTLSeconds          int64 `json:"leaseTTLSeconds"`
		ContentHashMaxMB         int   `json:"contentHashMaxMB"`
		MaxConcurrentHashes      int   `json:"maxConcurrentHashes"`
		VerifyHashOnEveryRequest bool  `json:"verifyHashOnEveryRequest"`
	} `json:"downloads"`
	Auth struct {
		UploadLeaseTTLSeconds int64 `json:"uploadLeaseTTLSeconds"`
	} `json:"auth"`
	Server struct {
		KeepaliveIdleTimeoutSeconds int64 `json:"keepaliveIdleTimeoutSeconds"`
	} `json:"server"`
	ConfigWritable bool `json:"configWritable"`
}

type resourceRequest struct {
	AccountAccess   *config.AccountAccess `json:"accountAccess"`
	ResourceVersion string                `json:"resourceVersion"`
	Disabled        bool                  `json:"disabled"`
	ID              string                `json:"id"`
	Name            string                `json:"name"`
	Type            string                `json:"type"`
	Path            string                `json:"path"`
	AllowDownload   bool                  `json:"allowDownload"`
	AllowUpload     bool                  `json:"allowUpload"`
}

type uploadLimitsDTO struct {
	UploadMaxMB        int      `json:"uploadMaxMB"`
	UploadMaxFileMB    int      `json:"uploadMaxFileMB"`
	UploadMaxFiles     int      `json:"uploadMaxFiles"`
	UploadMaxBytes     int64    `json:"uploadMaxBytes"`
	UploadMaxFileBytes int64    `json:"uploadMaxFileBytes"`
	AllowedExtensions  []string `json:"allowedExtensions"`
	BlockedExtensions  []string `json:"blockedExtensions"`
}

func (s *Server) dirs(c *fiber.Ctx) error {
	// The visitor can remain on the landing page while the host adds a
	// share. An unchanged poll should not touch every root or log another
	// directory read. The binding never survives a visitor runtime restart.
	watch := s.visitor != nil && c.Query("watch") == "1"
	s.configMu.RLock()
	cfg, revision := s.config, s.configRevision
	s.configMu.RUnlock()
	c.Set(fiber.HeaderCacheControl, "no-store")
	version := strconv.FormatUint(revision, 10)
	if watch && c.Query("since") == version {
		return c.JSON(fiber.Map{"revision": version})
	}
	_ = s.store.Audit("dirs", s.clientIP(c), "查看目录配置")
	includeRoot := c.Locals("role") == "admin"
	resources := cfg.Resources()
	out := make([]dirDTO, 0, len(resources))
	for _, dir := range resources {
		if !s.canAccessResource(c, dir) {
			continue
		}
		fingerprint := s.checkedResourceFingerprint(dir)
		if fingerprint == "" {
			continue
		}
		item := dirToDTO(dir, includeRoot)
		item.ResourceVersion = resourceVersion(fingerprint)
		out = append(out, item)
	}
	if watch {
		return c.JSON(fiber.Map{"revision": version, "dirs": out})
	}
	return c.JSON(out)
}

func (s *Server) uploadPolicy(c *fiber.Ctx) error {
	cfg := s.cfg()
	return c.JSON(uploadLimitsDTO{
		UploadMaxMB:        cfg.Storage.UploadMaxMB,
		UploadMaxFileMB:    cfg.Storage.UploadMaxFileMB,
		UploadMaxFiles:     cfg.Storage.UploadMaxFiles,
		UploadMaxBytes:     mbToBytes(cfg.Storage.UploadMaxMB),
		UploadMaxFileBytes: mbToBytes(cfg.Storage.UploadMaxFileMB),
		AllowedExtensions:  append([]string{}, cfg.Storage.AllowedExtensions...),
		BlockedExtensions:  append([]string{}, cfg.Storage.BlockedExtensions...),
	})
}

func dirToDTO(dir config.Dir, includeRoot bool) dirDTO {
	item := dirDTO{
		ID:            dir.ID,
		Name:          dir.Name,
		Type:          dir.Type,
		AllowDownload: dir.AllowDownload,
		AllowUpload:   dir.AllowUpload,
		CanDownload:   dir.AllowDownload,
		CanUpload:     dir.AllowUpload,
	}
	if includeRoot {
		// 真实根路径只给管理员看，普通用户只拿到逻辑资源 ID 和权限标记。
		item.Root = dir.Path
		item.AccountAccess = dir.AccountAccess
	}
	return item
}

// A management draft also depends on the displayed name and the saved path.
// Keep this separate from upload bindings: renaming must not revoke a lease.
func editableResource(dir config.Dir) dirDTO {
	item := dirToDTO(dir, true)
	item.ResourceVersion = resourceVersion(fingerprintAtPath(dir, dir.Path) + "\x00" + dir.Name)
	return item
}

func checkEditVersion(dir config.Dir, version string) error {
	if version != "" && version != editableResource(dir).ResourceVersion {
		return newCodedAPIError(fiber.StatusConflict, "resource_changed", "共享设置已更改，请刷新后重新编辑。")
	}
	return nil
}

func (s *Server) safeConfig(c *fiber.Ctx) error {
	cfg := s.cfg()
	out := safeConfigDTO{Accounts: cfg.Accounts, Resources: make([]dirDTO, 0, len(cfg.Resources())), ConfigWritable: s.configPath != "" && !cfg.Legacy()}
	for _, dir := range cfg.Resources() {
		out.Resources = append(out.Resources, editableResource(dir))
	}
	out.Storage.UploadMaxMB = cfg.Storage.UploadMaxMB
	out.Storage.UploadMaxFileMB = cfg.Storage.UploadMaxFileMB
	out.Storage.UploadMaxFiles = cfg.Storage.UploadMaxFiles
	out.Storage.AllowedExtensions = append([]string{}, cfg.Storage.AllowedExtensions...)
	out.Storage.BlockedExtensions = append([]string{}, cfg.Storage.BlockedExtensions...)
	out.Storage.DirectoryListScanLimit = cfg.Storage.DirectoryListScanLimit
	out.Storage.DirectoryListMaxPageSize = cfg.Storage.DirectoryListMaxPageSize
	out.Storage.UploadTempCleanupMaxEntries = cfg.Storage.UploadTempCleanupMaxEntries
	out.Storage.UploadTempCleanupMaxDurationSeconds = cfg.Storage.UploadTempCleanupMaxDurationSeconds
	out.FilePicker.MaxScanEntries = cfg.FilePicker.MaxScanEntries
	out.FilePicker.MaxPageSize = cfg.FilePicker.MaxPageSize
	out.Tokens.DefaultTTLSeconds = cfg.Tokens.DefaultTTLSeconds
	out.Tokens.MaxTTLSeconds = cfg.Tokens.MaxTTLSeconds
	out.Tokens.UploadMaxMB = cfg.Tokens.UploadMaxMB
	out.Downloads.LeaseTTLSeconds = cfg.Downloads.LeaseTTLSeconds
	out.Downloads.ContentHashMaxMB = cfg.Downloads.ContentHashMaxMB
	out.Downloads.MaxConcurrentHashes = cfg.Downloads.MaxConcurrentHashes
	out.Downloads.VerifyHashOnEveryRequest = cfg.Downloads.VerifyHashOnEveryRequest
	out.Auth.UploadLeaseTTLSeconds = cfg.Auth.UploadLeaseTTLSeconds
	out.Server.KeepaliveIdleTimeoutSeconds = cfg.Server.KeepaliveIdleTimeoutSeconds
	_ = s.store.Audit("config_view", s.clientIP(c), "查看可视化配置")
	return c.JSON(out)
}

func (s *Server) resolveResourceRequest(in resourceRequest) (config.Dir, error) {
	if in.Disabled {
		return config.Dir{}, fiber.NewError(fiber.StatusBadRequest, "请在本机控制中心暂停共享。")
	}
	if !fsutil.ValidResourcePathText(in.Path) {
		return config.Dir{}, invalidResourcePathTextError()
	}
	in.Path = s.cfg().ResolvePath(in.Path)
	return resourceFromRequest(in)
}

func (s *Server) createResource(c *fiber.Ctx) error {
	var in resourceRequest
	if err := c.BodyParser(&in); err != nil {
		return fiber.ErrBadRequest
	}
	if strings.TrimSpace(in.ID) == "" {
		id, _, err := security.NewToken()
		if err != nil {
			return err
		}
		in.ID = "r-" + id[:16]
		if strings.TrimSpace(in.Name) == "" {
			in.Name = filepath.Base(in.Path)
		}
	}
	resource, err := s.resolveResourceRequest(in)
	if err != nil {
		return err
	}
	if err := s.updateConfigResources(func(resources []config.Dir) ([]config.Dir, error) {
		for _, existing := range resources {
			if existing.ID == resource.ID {
				return nil, fiber.NewError(fiber.StatusConflict, "共享标识已在使用，请换一个或留空自动生成。")
			}
		}
		if !resource.AllowDownload && !resource.AllowUpload {
			return nil, fiber.NewError(fiber.StatusBadRequest, "请至少允许上传或下载。")
		}
		access, err := ResolveAccountAccess(nil, in.AccountAccess, s.store.ValidateAccountKeys)
		if err != nil {
			return nil, err
		}
		resource.AccountAccess = access
		if err := validateResourcePathWithHook(resource, s.beforeResourceFileOpen); err != nil {
			return nil, err
		}
		if err := s.validateResourceSelection(s.cfg(), resource); err != nil {
			return nil, err
		}
		canonicalPath, err := canonicalSelectionPath(resource.Path, "路径不存在，请先确认服务端路径。")
		if err != nil {
			return nil, err
		}
		resource.Path = canonicalPath
		return append(resources, resource), nil
	}); err != nil {
		return err
	}
	s.criticalAudit("config_resource_create", s.clientIP(c), fmt.Sprintf("新增%s资源 %s", resourceTypeLabel(resource.Type), resource.ID))
	return c.JSON(editableResource(resource))
}

func (s *Server) updateResource(c *fiber.Ctx) error {
	var in resourceRequest
	if err := c.BodyParser(&in); err != nil {
		return fiber.ErrBadRequest
	}
	// Fiber reuses the route buffer after this handler. The live config (and
	// the fallback display name) must keep the same ID as the saved settings.
	in.ID = strings.Clone(c.Params("id"))
	resource, err := s.resolveResourceRequest(in)
	if err != nil {
		return err
	}
	if err := s.updateConfigResources(func(resources []config.Dir) ([]config.Dir, error) {
		for i, existing := range resources {
			if existing.ID == resource.ID {
				if err := checkEditVersion(existing, in.ResourceVersion); err != nil {
					return nil, err
				}
				access, err := ResolveAccountAccess(existing.AccountAccess, in.AccountAccess, s.store.ValidateAccountKeys)
				if err != nil {
					return nil, err
				}
				if in.ResourceVersion == "" && !config.SameAccountAccess(existing.AccountAccess, access) {
					return nil, newCodedAPIError(fiber.StatusConflict, "resource_changed", "请刷新共享位置后再修改访问范围。")
				}
				resource.AccountAccess = access
				cfg := s.cfg()
				if err := s.validateProtectedResourcePath(cfg, existing); err != nil {
					return nil, err
				}
				if s.resourceRequiresLegacyRestrictions(cfg, existing) {
					if err := validateLegacyResourceUpdate(existing, resource); err != nil {
						return nil, err
					}
				} else {
					if err := s.validateResourceSelection(cfg, resource); err != nil {
						return nil, err
					}
					if err := validateResourcePathWithHook(resource, s.beforeResourceFileOpen); err != nil {
						return nil, err
					}
					canonicalPath, err := canonicalSelectionPath(resource.Path, "路径不存在，请先确认服务端路径。")
					if err != nil {
						return nil, err
					}
					if resource.Path != existing.Path {
						resource.Path = canonicalPath
					}
				}
				resources[i] = resource
				return resources, nil
			}
		}
		return nil, fiber.ErrNotFound
	}); err != nil {
		return err
	}
	s.criticalAudit("config_resource_update", s.clientIP(c), fmt.Sprintf("修改%s资源 %s", resourceTypeLabel(resource.Type), resource.ID))
	return c.JSON(editableResource(resource))
}

func (s *Server) deleteResource(c *fiber.Ctx) error {
	id := strings.TrimSpace(c.Params("id"))
	if id == "" {
		return fiber.ErrBadRequest
	}
	if err := s.updateConfigResources(func(resources []config.Dir) ([]config.Dir, error) {
		out := make([]config.Dir, 0, len(resources))
		found := false
		for _, existing := range resources {
			if existing.ID == id {
				if err := checkEditVersion(existing, c.Query("resourceVersion")); err != nil {
					return nil, err
				}
				found = true
				continue
			}
			out = append(out, existing)
		}
		if !found {
			return nil, fiber.ErrNotFound
		}
		return out, nil
	}); err != nil {
		return err
	}
	s.criticalAudit("config_resource_delete", s.clientIP(c), "删除资源 "+id)
	return c.JSON(fiber.Map{"ok": true})
}

func (s *Server) updateUploadPolicy(c *fiber.Ctx) error {
	var in uploadPolicyRequest
	if err := c.BodyParser(&in); err != nil {
		return fiber.ErrBadRequest
	}
	if err := s.updateConfig(func(next *config.Config) error {
		next.Storage.AllowedExtensions = append([]string{}, in.AllowedExtensions...)
		next.Storage.BlockedExtensions = append([]string{}, in.BlockedExtensions...)
		return nil
	}); err != nil {
		return err
	}
	saved := s.cfg()
	s.criticalAudit("config_upload_policy_update", s.clientIP(c), fmt.Sprintf("允许 %d 项，阻断 %d 项", len(saved.Storage.AllowedExtensions), len(saved.Storage.BlockedExtensions)))
	return c.JSON(uploadPolicyResponse{AllowedExtensions: saved.Storage.AllowedExtensions, BlockedExtensions: saved.Storage.BlockedExtensions})
}

func (s *Server) hostPausedID(id string) bool {
	for _, d := range s.hostPaused {
		if d.ID == id {
			return true
		}
	}
	return false
}

// Paused items remain owned by the local host. Neither a stale account edit
// nor a new ID for the same location can silently grant access again.
func ValidateHostPaused(active, paused []config.Dir) error {
	for _, p := range paused {
		for _, a := range active {
			if same, err := fsutil.SamePath(a.Path, p.Path); a.ID == p.ID || same || err != nil {
				return fiber.NewError(fiber.StatusConflict, "共享内容与已暂停的项目冲突。请先在本机控制中心恢复或移除该项目。")
			}
		}
	}
	// A paused entry is still part of the saved selection. Do not allow an
	// edit of a nested/containing share to silently change its audience or
	// leave a pause that cannot be resumed with its original permissions.
	if len(paused) > 0 && len(active) > 0 {
		if err := validateAccessOverlap(slices.Concat(active, paused)); err != nil {
			var conflict *codedAPIError
			if errors.As(err, &conflict) && conflict.code == "account_access_overlap" {
				return newCodedAPIError(fiber.StatusConflict, conflict.code, "这个位置与已暂停的共享范围重叠。请保留相同的访问范围，或先在本机控制中心移除重叠的共享项。")
			}
			return err
		}
	}
	return nil
}

func (s *Server) updateConfigResources(mutator func([]config.Dir) ([]config.Dir, error)) error {
	var oldResources []config.Dir
	var changedIDs []string
	if err := s.updateConfigWithBeforePublish(func(next *config.Config) error {
		resources, err := mutator(next.Resources())
		if err != nil {
			return err
		}
		if err := validateAccessOverlap(resources); err != nil {
			return err
		}
		next.SetResources(resources)
		return ValidateHostPaused(next.Resources(), s.hostPaused)
	}, func(old, next *config.Config) error {
		oldResources = old.Resources()
		changedIDs = changedResourceIDs(oldResources, next.Resources())
		if len(changedIDs) == 0 {
			return nil
		}
		return s.revokeResourceAuthorizations(changedIDs)
	}, func() {
		if len(changedIDs) > 0 {
			s.transfers.cancelUploadsByDirIDs(changedIDs)
		}
	}); err != nil {
		return err
	}
	if len(changedIDs) > 0 {
		wanted := make(map[string]struct{}, len(changedIDs))
		for _, id := range changedIDs {
			wanted[id] = struct{}{}
		}
		roots := make([]config.Dir, 0, len(changedIDs))
		for _, dir := range oldResources {
			if _, ok := wanted[dir.ID]; ok {
				roots = append(roots, dir)
			}
		}
		s.triggerUploadTempCleanup(uploadTempCleanupRequest{Source: uploadCleanupSourceResourceChange, Roots: roots})
	}
	return nil
}

func (s *Server) revokeResourceAuthorizations(dirIDs []string) error {
	if s.revokeResourceAccess != nil {
		return s.revokeResourceAccess(dirIDs)
	}
	return s.store.RevokeTokensByDirIDsAndLeases(dirIDs)
}

func (s *Server) updateConfig(mutator func(*config.Config) error) error {
	return s.updateConfigWithBeforePublish(mutator, nil, nil)
}

func (s *Server) updateConfigWithBeforePublish(mutator func(*config.Config) error, beforePublish func(old, next *config.Config) error, afterPublished func()) error {
	if s.cfg().Legacy() {
		return fiber.NewError(fiber.StatusConflict, "旧版配置仅支持读取，请先停止服务并运行 -migrate-config -config 配置路径。")
	}
	if s.configPath == "" {
		return fiber.NewError(fiber.StatusServiceUnavailable, "当前服务未记录配置文件路径，不能在线写回配置。")
	}
	s.configWriteMu.Lock()
	defer s.configWriteMu.Unlock()
	old := s.cfg().Clone()
	next := old.Clone()
	if err := mutator(next); err != nil {
		return err
	}
	prepared, normalized, err := s.prepareConfigSave(s.configPath, next)
	if err != nil {
		log.Printf("[ERROR] config prepare failed: %v", err)
		if errors.Is(err, config.ErrInvalidConfig) {
			return fiber.NewError(fiber.StatusBadRequest, "配置内容无效，请检查后重试。")
		}
		return fiber.NewError(fiber.StatusServiceUnavailable, "配置暂时无法写入，请稍后重试。")
	}
	defer prepared.Abort()
	if beforePublish != nil {
		if err := beforePublish(old, normalized); err != nil {
			log.Printf("[CRITICAL] config authorization revocation failed; prepared config aborted: %v", err)
			return fiber.NewError(fiber.StatusInternalServerError, "无法保存设置，请稍后重试。")
		}
	}
	totpChanged := old.Accounts.TOTPEnabled != normalized.Accounts.TOTPEnabled || old.Auth.TOTPSecret != normalized.Auth.TOTPSecret
	gateHeld := afterPublished != nil || totpChanged
	if gateHeld {
		s.transferGateMu.Lock()
	}
	if totpChanged {
		if err := s.store.RevokeTOTPAccess(); err != nil {
			s.transferGateMu.Unlock()
			return fiber.NewError(fiber.StatusInternalServerError, "无法停用原有的动态码会话，请重试。")
		}
		s.totpGeneration.Add(1)
	}
	published, commitErr := s.commitConfigSave(prepared)
	if published {
		// rename 成功后磁盘配置已经对新进程可见，即使目录同步失败也必须切换当前进程内存配置。
		s.replaceConfig(normalized)
		if afterPublished != nil {
			afterPublished()
		}
	}
	if gateHeld {
		s.transferGateMu.Unlock()
	}
	if commitErr != nil {
		if published {
			log.Printf("[CRITICAL] config published but parent directory sync failed: %v", commitErr)
			if beforePublish != nil {
				if auditErr := s.store.Audit("config_resource_published_sync_failed", "", "资源配置已发布，但目录同步失败"); auditErr != nil {
					log.Printf("[CRITICAL] failed to persist config sync failure audit: %v", auditErr)
				}
			}
			return fiber.NewError(fiber.StatusInternalServerError, "设置已生效，但无法确认是否保存成功。请刷新页面并检查当前设置。")
		} else {
			log.Printf("[ERROR] config publish failed after authorization revocation: %v", commitErr)
		}
		return fiber.NewError(fiber.StatusInternalServerError, "无法保存设置，请稍后重试。")
	}
	return nil
}

func (s *Server) prepareConfigSave(path string, next *config.Config) (*config.PreparedSave, *config.Config, error) {
	if s.prepareConfig != nil {
		return s.prepareConfig(path, next)
	}
	return config.PrepareAtomic(path, next)
}

func (s *Server) commitConfigSave(prepared *config.PreparedSave) (bool, error) {
	if s.commitPreparedConfig != nil {
		return s.commitPreparedConfig(prepared)
	}
	return prepared.Commit()
}

func mbToBytes(value int) int64 {
	if value <= 0 {
		return 0
	}
	return int64(value) * 1024 * 1024
}
