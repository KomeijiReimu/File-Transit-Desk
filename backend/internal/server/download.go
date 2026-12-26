package server

import (
	"database/sql"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/fsutil"
	"filetrans-backend/internal/security"
	"filetrans-backend/internal/store"

	"github.com/gofiber/fiber/v2"
)

type downloadLeaseRequest struct {
	DirID           string `json:"dirId"`
	Path            string `json:"path"`
	ResourceVersion string `json:"resourceVersion"`
}

type downloadLeaseResponse struct {
	URL       string    `json:"url"`
	ExpiresAt time.Time `json:"expiresAt"`
}

func (s *Server) downloadFile(c *fiber.Ctx) error {
	dir, err := s.dirFromQuery(c)
	if err != nil {
		return err
	}
	if !dir.AllowDownload {
		return fiber.ErrForbidden
	}
	full, safePath, info, err := s.resolveDownloadFile(dir, c.Query("path"))
	if err != nil {
		return err
	}
	full, info, err = s.revalidateDownloadFile(dir, c.Query("path"), info)
	if err != nil {
		return err
	}
	if !s.sessionResourceCurrent(c, dir) {
		return fiber.ErrForbidden
	}
	s.bestEffortAudit("download", s.clientIP(c), fmt.Sprintf("目录 %s，文件 %s", dir.ID, displayPath(safePath)))
	if err := sendDownload(c, full, info); err != nil {
		return err
	}
	s.registerDownloadTransfer(c, "session", dir.ID, safePath)
	return nil
}

func (s *Server) createDownloadLease(c *fiber.Ctx) error {
	sessionID := fmt.Sprint(c.Locals("sessionID"))
	if err := s.checkLeaseCreationRate(c, "session:"+sessionID, false); err != nil {
		return err
	}
	var in downloadLeaseRequest
	if err := c.BodyParser(&in); err != nil {
		return fiber.ErrBadRequest
	}
	dir, err := s.accessibleDir(c, in.DirID)
	if err != nil {
		return err
	}
	if !dir.AllowDownload {
		return fiber.ErrForbidden
	}
	// A selection can outlive the resource it was made on. Legacy clients
	// omit the version; never use a stale selection to sign a replacement.
	changed := func() error {
		return newCodedAPIError(409, "resource_version_changed", "共享位置或权限已更改，请刷新后重新选择文件。")
	}
	if in.ResourceVersion != "" {
		if fp := s.checkedResourceFingerprint(dir); fp == "" || resourceVersion(fp) != in.ResourceVersion {
			return changed()
		}
	}
	// 下载不直接暴露长期会话 URL，而是先把当前文件状态绑定到短期票据。
	full, safePath, info, err := s.resolveDownloadFile(dir, in.Path)
	if err != nil {
		return err
	}
	fileSHA256, checkedInfo, err := s.downloadLeaseFileHash(c, full, info)
	if err != nil {
		return err
	}
	_, info, err = s.revalidateDownloadFile(dir, safePath, checkedInfo)
	if err != nil {
		return err
	}
	fingerprint := s.checkedResourceFingerprint(dir)
	if fingerprint == "" || in.ResourceVersion != "" && resourceVersion(fingerprint) != in.ResourceVersion {
		return changed()
	}
	lease, plain, err := s.createLeaseRecord(c, dir, nil, store.DownloadLease{
		Source:              "session",
		SessionID:           sql.NullString{String: sessionID, Valid: true},
		Role:                fmt.Sprint(c.Locals("role")),
		DirID:               dir.ID,
		Path:                safePath,
		FileSize:            info.Size(),
		FileMtime:           normalizedFileMtime(info),
		FileSHA256:          fileSHA256,
		ResourceFingerprint: fingerprint,
	})
	if err != nil {
		return s.creationStoreError(c, err)
	}
	s.criticalAudit("download_lease_create", s.clientIP(c), fmt.Sprintf("目录 %s，文件 %s", dir.ID, displayPath(safePath)))
	return c.JSON(downloadLeaseResponse{URL: s.downloadLeaseURL(plain, false), ExpiresAt: lease.ExpiresAt})
}

func (s *Server) downloadByLease(c *fiber.Ctx) error {
	plain := strings.TrimSpace(c.Query("lease"))
	if plain == "" {
		return fiber.ErrUnauthorized
	}
	hash := security.HashToken(plain)
	lease, err := s.store.DownloadLeaseByHash(hash)
	if err != nil || !time.Now().Before(lease.ExpiresAt) {
		// 票据过期或不存在时统一返回未授权，不暴露是否曾存在。
		return fiber.ErrUnauthorized
	}
	dir, ok := s.cfg().Dir(lease.DirID)
	if !ok || !allowsLeaseOwner(dir, lease.Source, lease.Role, lease.UserID) {
		return fiber.ErrForbidden
	}
	if !s.matchesResourceBinding(lease.ResourceFingerprint, dir) {
		s.criticalAudit("download_lease_resource_changed", s.clientIP(c), fmt.Sprintf("下载授权 #%d，目录 %s", lease.ID, lease.DirID))
		return fiber.NewError(fiber.StatusForbidden, "共享内容已更改，请重新获取下载链接。")
	}
	if !dir.AllowDownload {
		return fiber.ErrForbidden
	}
	full, _, info, err := s.resolveDownloadFile(dir, lease.Path)
	if err != nil {
		return downloadFileSafetyError(errDownloadFileChanged)
	}
	// 下载票据绑定文件大小、修改时间和可选内容哈希，避免同一路径文件被替换后继续复用旧授权。
	if info.Size() != lease.FileSize || !normalizedFileMtime(info).Equal(lease.FileMtime.UTC()) {
		s.criticalAudit("download_lease_file_changed", s.clientIP(c), fmt.Sprintf("目录 %s，文件 %s", lease.DirID, displayPath(lease.Path)))
		return fiber.NewError(fiber.StatusConflict, "文件已变化，请重新获取下载链接。")
	}
	firstUse := false
	if !lease.LastUsedAt.Valid {
		full, info, firstUse, err = s.ensureDownloadLeaseFirstUse(c, lease, dir, full, info)
	} else {
		checkedInfo := info
		if s.cfg().Downloads.VerifyHashOnEveryRequest {
			checkedInfo, err = s.verifyDownloadLeaseContent(c, lease, full, info)
		}
		if err == nil {
			full, info, err = s.revalidateDownloadFile(dir, lease.Path, checkedInfo)
		}
	}
	if err != nil {
		return downloadHashRequestError(c, err)
	}
	if err := s.store.AdmitDownloadLease(hash, time.Now()); err != nil {
		return fiber.ErrUnauthorized
	}
	if firstUse {
		source := "登录后下载"
		if lease.Source == "public_token" {
			source = "通过分享链接下载"
		}
		_ = s.store.Audit("download_lease_use", s.clientIP(c), fmt.Sprintf("%s，目录 %s，文件 %s", source, lease.DirID, displayPath(lease.Path)))
	}
	if err := sendDownload(c, full, info); err != nil {
		return err
	}
	s.registerDownloadTransfer(c, "download_lease", lease.DirID, lease.Path)
	return nil
}

func (s *Server) registerDownloadTransfer(c *fiber.Ctx, source, dirID, path string) {
	response := c.Response()
	if c.Method() == fiber.MethodHead || response.SkipBody || !response.IsBodyStream() ||
		(response.StatusCode() != fiber.StatusOK && response.StatusCode() != fiber.StatusPartialContent) {
		return
	}
	// sendDownload has resolved Range; Content-Length describes this response,
	// not the whole file. -1 explicitly denotes an unknown response size.
	size := int64(response.Header.ContentLength())
	if size == 0 {
		return
	}
	if size < 0 {
		size = -1
	}
	id, _, _ := security.NewToken()
	rec := &transferRecord{ID: id, Type: "download", Status: transferActive, Source: source, DirID: dirID, Path: filepath.Dir(path), FileName: filepath.Base(path), TotalBytes: size, StartedAt: time.Now(), UpdatedAt: time.Now(), ClientIP: s.clientIP(c), Cancelable: false, BestEffort: true}
	s.transfers.add(rec)
	c.Context().SetUserValue(downloadCleanupKey, requestCleanup(func() { s.transfers.remove(id) }))
}

// Leases are bearer credentials. The fingerprint binds the membership set at
// issue time; the store checks account revocation without requiring a cookie.
func allowsLeaseOwner(dir config.Dir, source, role string, userID sql.NullInt64) bool {
	return dir.AccountAccess == nil || source == "session" && (role == "admin" || userID.Valid)
}

// Serialize only final admission and insertion with revoke-before-publish.
// Path resolution, hashing and audits must stay outside these locks.
func (s *Server) withLeaseAuthorization(c *fiber.Ctx, dir config.Dir, token *store.Token, issue func() error) error {
	s.configWriteMu.Lock()
	defer s.configWriteMu.Unlock()
	if token == nil {
		if !s.sessionResourceCurrent(c, dir) {
			return fiber.ErrForbidden
		}
		return issue()
	}
	current, ok := s.cfg().Dir(dir.ID)
	if !ok || current.AccountAccess != nil || !sameResourceAuthorization(dir, current) {
		return fiber.ErrForbidden
	}
	// Explicit link revocation also removes outstanding leases. Do not insert
	// one after that deletion. A download may have reserved the final use.
	s.transferGateMu.RLock()
	defer s.transferGateMu.RUnlock()
	latest, err := s.store.TokenByHash(token.Hash)
	if err != nil || latest.ID != token.ID || latest.Revoked || latest.ExpiresAt.Valid && !time.Now().Before(latest.ExpiresAt.Time) {
		return fiber.ErrForbidden
	}
	return issue()
}

func (s *Server) createLeaseRecord(c *fiber.Ctx, dir config.Dir, token *store.Token, lease store.DownloadLease) (store.DownloadLease, string, error) {
	plain, hash, err := security.NewToken()
	if err != nil {
		return lease, "", err
	}
	now := time.Now()
	// 数据库只保存哈希；plain 只返回给本次响应，用于浏览器跳转下载。
	lease.Hash = hash
	if lease.ExpiresAt.IsZero() {
		lease.ExpiresAt = now.Add(s.downloadLeaseTTL())
	}
	lease.CreatedAt = now
	err = s.withLeaseAuthorization(c, dir, token, func() error {
		limits := s.cfg().Abuse.Creation
		return s.store.CreateDownloadLeaseLimited(&lease, limits.MaxOutstandingLeasesTotal, limits.MaxOutstandingLeasesOwner)
	})
	if err != nil {
		return lease, "", err
	}
	return lease, plain, nil
}

func publicLeaseExpiry(now time.Time, ttl time.Duration, tokenExpiresAt sql.NullTime) time.Time {
	// 公开下载票据不应长于公开 token 自身，避免 token 过期后仍留下不可见的下载授权窗口。
	expiresAt := now.Add(ttl)
	if tokenExpiresAt.Valid && tokenExpiresAt.Time.Before(expiresAt) {
		return tokenExpiresAt.Time
	}
	return expiresAt
}

func (s *Server) downloadLeaseTTL() time.Duration {
	ttl := time.Duration(s.cfg().Downloads.LeaseTTLSeconds) * time.Second
	maxTTL := time.Duration(s.cfg().Downloads.LeaseMaxTTLSeconds) * time.Second
	// 二次夹紧可防止旧配置或手工构造的 Config 绕过 config.normalize。
	if maxTTL > 0 && ttl > maxTTL {
		return maxTTL
	}
	return ttl
}

func (s *Server) downloadLeaseURL(plain string, public bool) string {
	path := "/api/files/download-by-lease"
	if public {
		path = "/t/download-by-lease"
	}
	return path + "?lease=" + url.QueryEscape(plain)
}

func (s *Server) downloadLeaseFileHash(c *fiber.Ctx, full string, info os.FileInfo) (sql.NullString, os.FileInfo, error) {
	maxBytes := s.downloadLeaseHashMaxBytes()
	if maxBytes > 0 && info.Size() > maxBytes {
		// 大文件默认跳过内容哈希，用大小和 mtime 兜底，避免 Range 续传前反复读完整文件。
		return sql.NullString{String: "", Valid: true}, info, nil
	}
	// 内容哈希让小文件票据具备内容级绑定；大文件可通过配置选择是否启用，避免 Range 续传反复扫完整文件。
	hash, checkedInfo, err := s.hashDownloadFile(full)
	if err != nil {
		return sql.NullString{}, nil, downloadHashRequestError(c, err)
	}
	if s.afterDownloadFileHash != nil {
		s.afterDownloadFileHash()
	}
	return sql.NullString{String: hash, Valid: true}, checkedInfo, nil
}

func (s *Server) downloadLeaseHashMaxBytes() int64 {
	if s.cfg().Downloads.ContentHashMaxMB <= 0 {
		return 0
	}
	return int64(s.cfg().Downloads.ContentHashMaxMB) * 1024 * 1024
}

func (s *Server) resolveDownloadFile(dir config.Dir, rel string) (string, string, os.FileInfo, error) {
	if !s.resourceRootCurrent(dir) {
		return "", "", nil, fiber.ErrForbidden
	}
	if isFileResource(dir) {
		safeRel, err := fsutil.CleanRel(rel)
		if err != nil {
			return "", "", nil, friendlyPathError(err, "文件路径不存在，请刷新文件列表后重试。")
		}
		name := filepath.Base(dir.Path)
		if safeRel != "" && safeRel != name {
			return "", "", nil, fiber.ErrNotFound
		}
		full, err := fsutil.Canonical(dir.Path)
		if err != nil {
			return "", "", nil, fiber.ErrNotFound
		}
		info, err := os.Stat(full)
		if err != nil || !info.Mode().IsRegular() {
			return "", "", nil, fiber.ErrNotFound
		}
		return full, "", info, nil
	}
	full, safePath, err := fsutil.Resolve(dir.Path, rel)
	if err != nil {
		return "", "", nil, friendlyPathError(err, "文件路径不存在，请刷新文件列表后重试。")
	}
	info, err := os.Stat(full)
	if err != nil || !info.Mode().IsRegular() {
		return "", "", nil, fiber.ErrNotFound
	}
	return full, safePath, info, nil
}

func normalizedFileMtime(info os.FileInfo) time.Time {
	return info.ModTime().UTC()
}
