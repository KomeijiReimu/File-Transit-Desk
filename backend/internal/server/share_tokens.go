package server

import (
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"time"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/fsutil"
	"filetrans-backend/internal/security"
	"filetrans-backend/internal/store"

	"github.com/gofiber/fiber/v2"
)

type tokenRequest struct {
	Type       string     `json:"type"`
	DirID      string     `json:"dirId"`
	DirIDSnake string     `json:"dir_id"`
	Path       string     `json:"path"`
	ExpiresAt  *time.Time `json:"expiresAt"`
	ExpiresOld *time.Time `json:"expires_at"`
	TTLMinutes int64      `json:"ttlMinutes"`
	TTLSeconds int64      `json:"ttl_seconds"`
	MaxUses    int        `json:"maxUses"`
	MaxUsesOld int        `json:"max_uses"`
}

type tokenDTO struct {
	ID            int64      `json:"id"`
	Type          string     `json:"type"`
	DirID         string     `json:"dirId"`
	Path          string     `json:"path"`
	ExpiresAt     *time.Time `json:"expiresAt"`
	MaxUses       int        `json:"maxUses"`
	Uses          int        `json:"uses"`
	UploadedBytes int64      `json:"uploadedBytes"`
	Revoked       bool       `json:"revoked"`
	Valid         bool       `json:"valid"`
	Reason        string     `json:"reason,omitempty"`
	CreatedAt     time.Time  `json:"createdAt"`
}

type shareOriginDTO struct {
	Origin            string          `json:"origin"`
	Label             string          `json:"label"`
	Source            string          `json:"source"`
	Sources           []string        `json:"sources,omitempty"`
	Scope             string          `json:"scope"`
	Interface         string          `json:"interface,omitempty"`
	Interfaces        []string        `json:"interfaces,omitempty"`
	ListenMatch       *bool           `json:"listenMatch,omitempty"`
	ListenMatchStatus string          `json:"listenMatchStatus"`
	Listen            *shareListenDTO `json:"listen,omitempty"`
	Reachable         string          `json:"reachable"`
}

func (s *Server) shareOrigins(c *fiber.Ctx) error {
	cfg := s.cfg()
	current, ok := normalizeShareOrigin(c.Query("currentOrigin"))
	if !ok {
		// 请求来源只通过统一的 trusted-proxy 边界解析，不能直接采用客户端伪造的转发头。
		current, ok = normalizeShareOrigin(s.requestOrigin(c))
	}
	if !ok {
		current = defaultShareOriginContext(cfg.Server.Port)
	}
	listenEndpoint := s.listenEndpoint
	if listenEndpoint.Network == "" {
		var err error
		listenEndpoint, err = ResolveListenEndpoint(cfg.Server.Host, cfg.Server.Port)
		if err != nil {
			return err
		}
	}
	return c.JSON(buildShareOriginCandidates(listenEndpoint, current, localShareInterfaceAddresses()))
}

func (s *Server) listTokens(c *fiber.Ctx) error {
	tokens, err := s.managedTokens()
	if err != nil {
		return err
	}
	return c.JSON(tokens)
}

// Both management surfaces distinguish an exhausted link from one the
// operator has revoked. The former can still have outstanding download URLs.
func (s *Server) managedTokens() ([]tokenDTO, error) {
	tokens, err := s.store.Tokens()
	if err != nil {
		return nil, err
	}
	out := make([]tokenDTO, 0, len(tokens))
	now := time.Now()
	cfg := s.cfg()
	uploadMaxBytes := mbToBytes(cfg.Tokens.UploadMaxMB)
	for _, t := range tokens {
		if s.hostPausedID(t.DirID) {
			continue
		}
		dto := tokenToDTO(t, now, uploadMaxBytes)
		if dto.Valid {
			if t.ResourceFingerprint == "" {
				dto.Valid = false
				dto.Reason = "resource_binding_invalid"
			} else {
				dir, ok := cfg.Dir(t.DirID)
				if !ok {
					dto.Valid = false
					dto.Reason = "resource_unavailable"
				} else if !s.matchesPublicBinding(t.ResourceFingerprint, dir) {
					dto.Valid = false
					dto.Reason = "resource_binding_invalid"
				} else if !(t.Type == "download" && dir.AllowDownload || t.Type == "upload" && dir.AllowUpload) {
					dto.Valid = false
					dto.Reason = "permission_disabled"
				}
			}
		}
		out = append(out, dto)
	}
	return out, nil
}

func (s *Server) createToken(c *fiber.Ctx) error {
	if err := s.checkTokenCreationRate(c, fmt.Sprint(c.Locals("sessionID"))); err != nil {
		return err
	}
	var in tokenRequest
	if err := c.BodyParser(&in); err != nil {
		return fiber.ErrBadRequest
	}
	dirID := firstNonEmpty(in.DirID, in.DirIDSnake)
	cfg := s.cfg()
	dir, ok := cfg.Dir(dirID)
	if !ok {
		return fiber.ErrBadRequest
	}
	if dir.AccountAccess != nil || !s.canAccessResource(c, dir) || !s.resourceRootCurrent(dir) {
		return fiber.ErrForbidden
	}
	if in.Type != "download" && in.Type != "upload" {
		return fiber.ErrBadRequest
	}
	if in.Type == "download" && !dir.AllowDownload {
		return fiber.ErrForbidden
	}
	if in.Type == "upload" && !dir.AllowUpload {
		return fiber.ErrForbidden
	}
	var safePath string
	var fullPath string
	var err error
	if in.Type == "download" {
		// 下载令牌必须提前确认普通文件存在，避免对外发出不可用链接或特殊设备路径。
		fullPath, safePath, _, err = s.resolveDownloadFile(dir, in.Path)
	} else {
		// 上传令牌允许未来创建子目录，但必须确保最近存在父目录没有符号链接逃逸。
		fullPath, safePath, err = fsutil.ResolveForCreate(dir.Path, in.Path)
	}
	if err != nil {
		if in.Type == "download" {
			return fiber.NewError(fiber.StatusNotFound, "下载文件不存在，请先在文件浏览页确认文件路径。")
		}
		return friendlyPathError(err, "找不到共享内容，请核对路径后再创建分享。")
	}
	if in.Type != "download" {
		if err := ensureUploadTokenTarget(fullPath); err != nil {
			return err
		}
	}
	plain, hash, err := security.NewToken()
	if err != nil {
		return err
	}
	fingerprint := s.checkedResourceFingerprint(dir)
	if fingerprint == "" {
		return fiber.ErrForbidden
	}
	t := &store.Token{Hash: hash, Type: in.Type, DirID: dirID, Path: safePath, ResourceFingerprint: fingerprint, MaxUses: maxInt(in.MaxUses, in.MaxUsesOld), ExpiresAt: tokenExpiry(cfg, in)}
	if err := s.insertPublicToken(cfg, t); err != nil {
		return s.creationStoreError(c, err)
	}
	base := "/t/" + url.PathEscape(plain)
	publicURL := base + "/download"
	if in.Type == "upload" {
		publicURL = base + "/upload"
	}
	s.criticalAudit("token_create", s.clientIP(c), fmt.Sprintf("创建%s链接 #%d", tokenTypeLabel(t.Type), t.ID))
	return c.JSON(fiber.Map{"id": t.ID, "token": plain, "url": publicURL, "infoUrl": base + "/info"})
}

// Web and host links share the same publication boundary. Path checks run
// against an immutable snapshot, outside the configuration writer lock.
func (s *Server) insertPublicToken(checked *config.Config, token *store.Token) error {
	s.configWriteMu.Lock()
	defer s.configWriteMu.Unlock()
	cfg := s.cfg()
	dir, ok := cfg.Dir(token.DirID)
	if cfg != checked || !ok || dir.AccountAccess != nil {
		return fiber.ErrForbidden
	}
	return s.store.CreateTokenLimited(token, cfg.Abuse.Creation.MaxActiveTokens)
}

func ensureUploadTokenTarget(fullPath string) error {
	if fullPath == "" {
		return nil
	}
	current := fullPath
	for {
		info, err := os.Stat(current)
		if err == nil {
			if info.IsDir() {
				return nil
			}
			return fiber.NewError(fiber.StatusBadRequest, "上传位置是一个文件，请选择文件夹。")
		}
		if !errors.Is(err, os.ErrNotExist) {
			return friendlyPathError(err, "上传目录不可访问，请确认路径。")
		}
		parent := filepath.Dir(current)
		if parent == current {
			return nil
		}
		current = parent
	}
}

func tokenExpiry(cfg *config.Config, in tokenRequest) sql.NullTime {
	// 兼容新旧字段优先级：显式过期时间 > ttl_seconds/ttlMinutes > 默认 TTL。
	now := time.Now()
	maxExpiresAt := now.Add(time.Duration(cfg.Tokens.MaxTTLSeconds) * time.Second)
	expiresAt := in.ExpiresAt
	if expiresAt == nil {
		expiresAt = in.ExpiresOld
	}
	if expiresAt != nil {
		if cfg.Tokens.MaxTTLSeconds > 0 && expiresAt.After(maxExpiresAt) {
			return sql.NullTime{Time: maxExpiresAt, Valid: true}
		}
		return sql.NullTime{Time: *expiresAt, Valid: true}
	}
	ttlSeconds := in.TTLSeconds
	if ttlSeconds <= 0 && in.TTLMinutes > 0 {
		ttlSeconds = in.TTLMinutes * 60
	}
	if ttlSeconds <= 0 {
		ttlSeconds = cfg.Tokens.DefaultTTLSeconds
	}
	if cfg.Tokens.MaxTTLSeconds > 0 && ttlSeconds > cfg.Tokens.MaxTTLSeconds {
		ttlSeconds = cfg.Tokens.MaxTTLSeconds
	}
	return sql.NullTime{Time: now.Add(time.Duration(ttlSeconds) * time.Second), Valid: true}
}

func (s *Server) revokeToken(c *fiber.Ctx) error {
	s.transferGateMu.Lock()
	defer s.transferGateMu.Unlock()
	if err := s.store.RevokeTokenAndLeases(c.Params("id")); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return fiber.ErrNotFound
		}
		return err
	}
	s.criticalAudit("token_revoke", s.clientIP(c), "撤销分享链接 #"+c.Params("id"))
	return c.JSON(fiber.Map{"ok": true})
}

func (s *Server) deleteToken(c *fiber.Ctx) error {
	s.transferGateMu.Lock()
	defer s.transferGateMu.Unlock()
	if err := s.store.DeleteTokenAndLeases(c.Params("id")); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return fiber.ErrNotFound
		}
		return err
	}
	s.criticalAudit("token_delete", s.clientIP(c), "删除分享链接 #"+c.Params("id"))
	return c.JSON(fiber.Map{"ok": true})
}

func tokenToDTO(t store.Token, now time.Time, uploadMaxBytes int64) tokenDTO {
	var expiresAt *time.Time
	if t.ExpiresAt.Valid {
		expiresAt = &t.ExpiresAt.Time
	}
	valid, reason := tokenValidity(t, now)
	if valid && t.Type == "upload" && uploadMaxBytes > 0 && t.UploadedBytes >= uploadMaxBytes {
		// 上传容量是令牌级限制，和 maxUses 独立显示，前端据 reason 给出更准确文案。
		valid = false
		reason = "upload_quota_exhausted"
	}
	return tokenDTO{ID: t.ID, Type: t.Type, DirID: t.DirID, Path: t.Path, ExpiresAt: expiresAt, MaxUses: t.MaxUses, Uses: t.Uses, UploadedBytes: t.UploadedBytes, Revoked: t.Revoked, Valid: valid, Reason: reason, CreatedAt: t.CreatedAt}
}

func (s *Server) tokenUploadMaxBytes() int64 {
	return mbToBytes(s.cfg().Tokens.UploadMaxMB)
}

func tokenValidity(t store.Token, now time.Time) (bool, string) {
	if t.Revoked {
		return false, "revoked"
	}
	if t.ExpiresAt.Valid && !now.Before(t.ExpiresAt.Time) {
		return false, "expired"
	}
	if t.MaxUses > 0 && t.Uses >= t.MaxUses {
		return false, "exhausted"
	}
	return true, ""
}

func tokenTypeLabel(tokenType string) string {
	if tokenType == "upload" {
		return "上传"
	}
	if tokenType == "download" {
		return "下载"
	}
	return tokenType
}
