package server

import (
	"database/sql"
	"errors"
	"fmt"
	"log"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/fsutil"
	"filetrans-backend/internal/security"
	"filetrans-backend/internal/store"

	"github.com/gofiber/fiber/v2"
)

func (s *Server) createPublicDownloadLease(c *fiber.Ctx) error {
	tokenHash := security.HashToken(c.Params("token"))
	if err := s.checkLeaseCreationRate(c, "public:"+tokenHash, true); err != nil {
		return err
	}
	lease, plain, err := s.createPublicDownloadLeaseRecord(c)
	if err != nil {
		return s.creationStoreError(c, err)
	}
	return c.JSON(downloadLeaseResponse{URL: s.downloadLeaseURL(plain, true), ExpiresAt: lease.ExpiresAt})
}

func (s *Server) publicUploadRawByLease(c *fiber.Ctx) error {
	resp, err := s.handleRawUploadByLease(c, "public_token")
	if err != nil {
		return err
	}
	return c.JSON(resp)
}

func (s *Server) publicTokenInfo(c *fiber.Ctx) error {
	t, err := s.store.TokenByHash(security.HashToken(c.Params("token")))
	if err != nil {
		// 公开查询不区分不存在和不可用的内部细节，只返回前端可渲染的失效原因。
		return c.JSON(fiber.Map{"valid": false, "reason": "not_found"})
	}
	valid, reason := tokenValidity(t, time.Now())
	if valid && t.Type == "upload" {
		if maxBytes := s.tokenUploadMaxBytes(); maxBytes > 0 && t.UploadedBytes >= maxBytes {
			valid = false
			reason = "upload_quota_exhausted"
		}
	}
	if valid && t.ResourceFingerprint == "" {
		valid = false
		reason = "resource_binding_invalid"
	}
	cfg := s.cfg()
	dir, ok := cfg.Dir(t.DirID)
	if valid {
		if !ok {
			valid = false
			reason = "resource_unavailable"
		} else if !resourceAuthorizationFingerprintMatches(t.ResourceFingerprint, dir) {
			valid = false
			reason = "resource_binding_invalid"
		} else if t.Type == "download" && !dir.AllowDownload || t.Type == "upload" && !dir.AllowUpload {
			valid = false
			reason = "permission_disabled"
		}
	}
	if !valid {
		return c.JSON(fiber.Map{"valid": false, "reason": reason})
	}
	out := fiber.Map{"valid": true, "type": t.Type, "path": t.Path, "expiresAt": nil, "maxUses": t.MaxUses, "uses": t.Uses, "uploadedBytes": t.UploadedBytes, "uploadMaxBytes": s.tokenUploadMaxBytes(), "uploadMaxFileBytes": mbToBytes(cfg.Storage.UploadMaxFileMB), "uploadRequestMaxBytes": mbToBytes(cfg.Storage.UploadMaxMB), "allowedExtensions": cfg.Storage.AllowedExtensions, "blockedExtensions": cfg.Storage.BlockedExtensions}
	// Describe only the authorized target. Previewing the page must not reserve
	// a use, read the file body or create a download lease.
	out["dirName"] = dir.Name
	if t.Type == "download" {
		_, _, info, err := s.resolveDownloadFile(dir, t.Path)
		if err != nil {
			return c.JSON(fiber.Map{"valid": false, "reason": "resource_unavailable"})
		}
		out["fileSize"] = info.Size()
		if isFileResource(dir) {
			out["path"] = filepath.Base(dir.Path)
		}
	}
	if t.ExpiresAt.Valid {
		out["expiresAt"] = t.ExpiresAt.Time
	}
	return c.JSON(out)
}

func (s *Server) publicUploadPage(c *fiber.Ctx) error {
	t, dir, err := s.lookupPublicToken(c, "upload")
	if err != nil {
		return err
	}
	filePath := t.Path
	if filePath == "" {
		filePath = "/"
	}
	c.Type("html", "utf-8")
	return c.SendString(fmt.Sprintf(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>临时上传</title>
  <style>
    body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#f6f7fb;color:#1f2937}
    main{max-width:520px;margin:8vh auto;padding:28px;background:#fff;border-radius:20px;box-shadow:0 20px 60px rgba(15,23,42,.12)}
    h1{margin:0 0 10px;font-size:28px} p{color:#64748b;line-height:1.6} input{display:block;width:100%%;margin:18px 0;padding:14px;border:1px solid #d9e2ef;border-radius:12px}
    button{width:100%%;border:0;border-radius:12px;padding:14px 18px;background:#2563eb;color:white;font-weight:700;cursor:pointer}
    small{display:block;margin-top:14px;color:#94a3b8;word-break:break-all}
  </style>
</head>
<body>
<main>
  <h1>临时上传</h1>
  <p>请选择需要上传的文件。文件将上传到目录「%s」的路径「%s」。</p>
  <form method="post" enctype="multipart/form-data">
    <input type="file" name="files" multiple required>
    <button type="submit">开始上传</button>
  </form>
  <small>链接会按创建时设置的有效期和使用次数自动失效。</small>
</main>
</body>
</html>`, htmlEscape(dir.Name), htmlEscape(filePath)))
}

func (s *Server) createPublicUploadLease(c *fiber.Ctx) error {
	tokenHash := security.HashToken(c.Params("token"))
	if err := s.checkLeaseCreationRate(c, "public:"+tokenHash, true); err != nil {
		return err
	}
	var in uploadLeaseRequest
	if err := c.BodyParser(&in); err != nil {
		return fiber.ErrBadRequest
	}
	t, dir, err := s.lookupPublicToken(c, "upload")
	if err != nil {
		return err
	}
	if in.FileSize < 0 || in.FileSize > mbToBytes(s.cfg().Storage.UploadMaxFileMB) || in.FileSize > mbToBytes(s.cfg().Storage.UploadMaxMB) {
		return fiber.NewError(fiber.StatusRequestEntityTooLarge, fmt.Sprintf("单个文件不能超过 %d MB", s.cfg().Storage.UploadMaxFileMB))
	}
	if maxBytes := s.tokenUploadMaxBytes(); maxBytes > 0 && t.UploadedBytes+in.FileSize > maxBytes {
		return fiber.NewError(fiber.StatusRequestEntityTooLarge, "此上传链接的剩余容量不足。")
	}
	name := fsutil.SafeName(in.FileName)
	if name == "" || !s.extensionAllowed(name) {
		return fiber.NewError(fiber.StatusForbidden, "该文件扩展名不允许上传")
	}
	if err := os.MkdirAll(dir.Path, 0755); err != nil {
		return friendlyPathError(err, "上传目录不存在或不可访问。")
	}
	_, safeRel, err := fsutil.ResolveForCreate(dir.Path, t.Path)
	if err != nil {
		return friendlyPathError(err, "上传位置不可用，请联系分享者。")
	}
	if err := s.checkUploadDiskReserve(c, dir.Path, in.FileSize); err != nil {
		return err
	}
	plain, hash, err := security.NewToken()
	if err != nil {
		return err
	}
	currentDir, ok := s.cfg().Dir(t.DirID)
	if !ok || !currentDir.AllowUpload || !resourceAuthorizationFingerprintMatches(t.ResourceFingerprint, currentDir) {
		return fiber.ErrForbidden
	}
	now := time.Now()
	expiresAt := publicLeaseExpiry(now, time.Duration(s.cfg().Auth.UploadLeaseTTLSeconds)*time.Second, t.ExpiresAt)
	lease := store.UploadLease{Hash: hash, Source: "public_token", TokenID: sql.NullInt64{Int64: t.ID, Valid: true}, Role: "public", DirID: currentDir.ID, Path: safeRel, FileName: name, FileSize: in.FileSize, ResourceFingerprint: resourceAuthorizationFingerprint(currentDir), ExpiresAt: expiresAt, CreatedAt: now, ClientIP: s.clientIP(c)}
	resp, err := s.issueUploadLease(c, &lease, in.OperationID, plain, "/t/"+url.PathEscape(c.Params("token"))+"/upload", "/t/upload-raw-by-lease")
	if err != nil {
		return err
	}
	s.criticalAudit("upload_lease_create", s.clientIP(c), fmt.Sprintf("公开令牌 #%d，目录 %s，路径 %s，文件 %s", t.ID, dir.ID, displayPath(safeRel), name))
	return c.JSON(resp)
}

func (s *Server) publicDownload(c *fiber.Ctx) error {
	if _, _, err := s.lookupPublicToken(c, "download"); err != nil {
		return err
	}
	endpoint := "/t/" + url.PathEscape(c.Params("token")) + "/download-lease"
	c.Type("html", "utf-8")
	// 兼容旧后端下载链接：GET 只展示确认页，真正消耗次数的操作放到用户点击后的 POST。
	return c.SendString(fmt.Sprintf(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>确认下载</title>
  <style>
    body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#f6f7fb;color:#1f2937}
    main{max-width:520px;margin:8vh auto;padding:28px;background:#fff;border-radius:20px;box-shadow:0 20px 60px rgba(15,23,42,.12)}
    h1{margin:0 0 10px;font-size:28px} p{color:#64748b;line-height:1.6} button{width:100%%;border:0;border-radius:12px;padding:14px 18px;background:#2563eb;color:white;font-weight:700;cursor:pointer}
    small{display:block;margin-top:14px;color:#94a3b8;word-break:break-all}
  </style>
</head>
<body>
<main>
  <h1>确认下载</h1>
  <p>生成下载链接会计入一次使用次数。</p>
  <button id="download" type="button">开始下载</button>
  <small id="message"></small>
</main>
<script>
document.getElementById('download').addEventListener('click', async () => {
  const button = document.getElementById('download');
  const message = document.getElementById('message');
  button.disabled = true;
  button.textContent = '准备下载…';
  let failureMessage = '无法获取下载链接，请检查连接后重试。';
  try {
    const response = await fetch(%s, { method: 'POST' });
    const payload = await response.json();
    if (payload && typeof payload.error === 'string' && payload.error.trim()) failureMessage = payload.error;
    if (!response.ok || !payload || typeof payload.url !== 'string' || !payload.url.trim()) throw new Error();
    window.location.href = payload.url;
  } catch {
    button.disabled = false;
    button.textContent = '重试下载';
    message.textContent = failureMessage;
  }
});
</script>
</body>
</html>`, strconv.Quote(endpoint)))
}

func (s *Server) createPublicDownloadLeaseRecord(c *fiber.Ctx) (store.DownloadLease, string, error) {
	t, dir, err := s.lookupPublicToken(c, "download")
	if err != nil {
		return store.DownloadLease{}, "", err
	}
	full, safePath, info, err := s.resolveDownloadFile(dir, t.Path)
	if err != nil {
		return store.DownloadLease{}, "", err
	}
	fileSHA256, checkedInfo, err := s.downloadLeaseFileHash(c, full, info)
	if err != nil {
		return store.DownloadLease{}, "", err
	}
	reserved, reservedDir, err := s.reservePublicToken(c, "download", 0)
	if err != nil {
		return store.DownloadLease{}, "", err
	}
	if resourceAuthorizationFingerprint(dir) != resourceAuthorizationFingerprint(reservedDir) {
		s.releaseTokenUse(reserved.ID, 0, "public download resource recheck")
		return store.DownloadLease{}, "", fiber.ErrForbidden
	}
	full, info, err = s.revalidateDownloadFile(reservedDir, safePath, checkedInfo)
	if err != nil {
		s.releaseTokenUse(reserved.ID, 0, "public download final file recheck")
		return store.DownloadLease{}, "", err
	}
	_ = full
	lease, plain, err := s.createLeaseRecord(store.DownloadLease{
		Source:              "public_token",
		TokenID:             sql.NullInt64{Int64: reserved.ID, Valid: true},
		DirID:               dir.ID,
		Path:                safePath,
		FileSize:            info.Size(),
		FileMtime:           normalizedFileMtime(info),
		FileSHA256:          fileSHA256,
		ResourceFingerprint: resourceAuthorizationFingerprint(reservedDir),
		ExpiresAt:           publicLeaseExpiry(time.Now(), s.downloadLeaseTTL(), reserved.ExpiresAt),
	})
	if err != nil {
		s.releaseTokenUse(reserved.ID, 0, "public download lease create")
		return lease, "", err
	}
	// 公开下载令牌在兑换下载票据时消耗一次次数；后续 Range 续传只校验票据，不重复扣次数。
	s.criticalAudit("public_download_lease_create", s.clientIP(c), fmt.Sprintf("令牌 #%d，文件 %s", reserved.ID, displayPath(safePath)))
	return lease, plain, nil
}

func (s *Server) publicUpload(c *fiber.Ctx) error {
	// 公开上传先做轻量令牌校验，再解析 multipart，避免无效 token 也能迫使服务端处理大请求体。
	initialToken, initialDir, err := s.lookupPublicToken(c, "upload")
	if err != nil {
		return err
	}
	contentLength := int64(c.Request().Header.ContentLength())
	if contentLength <= 0 {
		return fiber.NewError(fiber.StatusLengthRequired, "公开上传需要请求头 Content-Length，请重新选择文件后再试。")
	}
	if contentLength > mbToBytes(s.cfg().Storage.UploadMaxMB) {
		return fiber.NewError(fiber.StatusRequestEntityTooLarge, fmt.Sprintf("单次上传总量不能超过 %d MB", s.cfg().Storage.UploadMaxMB))
	}
	permitID, err := s.acquireUploadPermit(c, initialDir.ID, initialToken.ResourceFingerprint, "token", strconv.FormatInt(initialToken.ID, 10))
	if err != nil {
		return err
	}
	defer s.transfers.releaseUploadPermit(permitID)
	t := initialToken
	if err := s.store.ReserveMultipartUpload(permitID, t, contentLength, s.tokenUploadMaxBytes()); err != nil {
		s.criticalAudit("token_denied", s.clientIP(c), "公开令牌不可用或已超出限制")
		if errors.Is(err, store.ErrTokenUploadLimitExceeded) {
			s.criticalAudit("token_upload_denied", s.clientIP(c), fmt.Sprintf("公开令牌 #%d 容量不足", t.ID))
			return fiber.NewError(fiber.StatusRequestEntityTooLarge, "此上传链接的剩余容量不足。")
		}
		if errors.Is(err, store.ErrTokenNotUsable) {
			return fiber.ErrForbidden
		}
		return err
	}
	defer func() {
		if err := s.store.ReleaseMultipartUpload(permitID); err != nil {
			log.Printf("[ERROR] release multipart reservation token_id=%d: %v", t.ID, err)
		}
	}()
	dir, ok := s.cfg().Dir(t.DirID)
	if !ok || !dir.AllowUpload || !resourceAuthorizationFingerprintMatches(t.ResourceFingerprint, dir) {
		s.releaseTokenUse(t.ID, contentLength, "public multipart resource recheck")
		return fiber.ErrForbidden
	}
	resp, err := s.saveStreamingMultipart(c, streamUploadOptions{dir: dir, rel: t.Path, source: "public_token", ownerType: "token", ownerID: strconv.FormatInt(t.ID, 10), permitID: permitID, expectedSize: -1, expectedFingerprint: t.ResourceFingerprint})
	if err != nil {
		s.releaseTokenUse(t.ID, contentLength, "public upload failure")
		s.criticalAudit("token_upload_failed", s.clientIP(c), fmt.Sprint(t.ID))
		return err
	}
	actualBytes := uploadResponseBytes(resp)
	if err := s.store.AdjustTokenUploadedBytes(t.ID, actualBytes-contentLength, s.tokenUploadMaxBytes()); err != nil {
		cleanupUploadedResponse(dir, resp)
		s.releaseTokenUse(t.ID, contentLength, "public upload byte adjustment")
		s.criticalAudit("token_upload_failed", s.clientIP(c), fmt.Sprint(t.ID))
		if errors.Is(err, store.ErrTokenUploadLimitExceeded) {
			s.criticalAudit("token_upload_denied", s.clientIP(c), fmt.Sprintf("公开令牌 #%d 容量不足", t.ID))
			return fiber.NewError(fiber.StatusRequestEntityTooLarge, "此上传链接的剩余容量不足。")
		}
		return err
	}
	_ = s.store.Audit("token_use", s.clientIP(c), fmt.Sprint(t.ID))
	return c.JSON(resp)
}

func uploadResponseBytes(resp uploadResponse) int64 {
	var total int64
	for _, file := range resp.Files {
		total += file.Size
	}
	return total
}

func cleanupUploadedResponse(dir config.Dir, resp uploadResponse) {
	for _, file := range resp.Files {
		full, _, err := fsutil.Resolve(dir.Path, file.Path)
		if err == nil {
			_ = os.Remove(full)
		}
	}
}

func (s *Server) releaseTokenUse(id int64, uploadBytes int64, context string) {
	if err := s.store.ReleaseTokenUse(id, uploadBytes); err != nil {
		// 只记录内部 ID 和固定上下文，不记录公开凭据或资源路径。
		log.Printf("[CRITICAL] token reservation rollback failed: context=%s token_id=%d err=%v", context, id, err)
	}
}

func (s *Server) reservePublicToken(c *fiber.Ctx, tokenType string, uploadBytes int64) (store.Token, config.Dir, error) {
	hash := security.HashToken(c.Params("token"))
	// 先做一次只读校验给出稳定错误，再用条件更新原子预占次数和容量。
	if _, _, err := s.lookupPublicToken(c, tokenType); err != nil {
		return store.Token{}, config.Dir{}, err
	}
	t, err := s.store.ReserveTokenUse(hash, tokenType, time.Now(), uploadBytes, s.tokenUploadMaxBytes())
	if err != nil {
		s.criticalAudit("token_denied", s.clientIP(c), "公开令牌不可用或已超出限制")
		if errors.Is(err, store.ErrTokenUploadLimitExceeded) {
			s.criticalAudit("token_upload_denied", s.clientIP(c), fmt.Sprintf("公开令牌 #%d 容量不足", t.ID))
			return t, config.Dir{}, fiber.NewError(fiber.StatusRequestEntityTooLarge, "此上传链接的剩余容量不足。")
		}
		if errors.Is(err, store.ErrTokenNotUsable) {
			return t, config.Dir{}, fiber.ErrForbidden
		}
		return t, config.Dir{}, err
	}
	dir, ok := s.cfg().Dir(t.DirID)
	if !ok {
		s.releaseTokenUse(t.ID, uploadBytes, "public token missing resource")
		return t, dir, fiber.ErrForbidden
	}
	if !resourceAuthorizationFingerprintMatches(t.ResourceFingerprint, dir) {
		s.releaseTokenUse(t.ID, uploadBytes, "public token resource fingerprint")
		return t, dir, fiber.ErrForbidden
	}
	if tokenType == "download" && !dir.AllowDownload {
		s.releaseTokenUse(t.ID, uploadBytes, "public download permission")
		return t, dir, fiber.ErrForbidden
	}
	if tokenType == "upload" && !dir.AllowUpload {
		s.releaseTokenUse(t.ID, uploadBytes, "public upload permission")
		return t, dir, fiber.ErrForbidden
	}
	return t, dir, nil
}

func (s *Server) lookupPublicToken(c *fiber.Ctx, tokenType string) (store.Token, config.Dir, error) {
	t, err := s.store.TokenByHash(security.HashToken(c.Params("token")))
	if err != nil {
		return t, config.Dir{}, fiber.ErrNotFound
	}
	if t.Type != tokenType {
		return t, config.Dir{}, fiber.ErrForbidden
	}
	if ok, _ := tokenValidity(t, time.Now()); !ok {
		return t, config.Dir{}, fiber.ErrForbidden
	}
	if tokenType == "upload" {
		if maxBytes := s.tokenUploadMaxBytes(); maxBytes > 0 && t.UploadedBytes >= maxBytes {
			return t, config.Dir{}, fiber.ErrForbidden
		}
	}
	dir, ok := s.cfg().Dir(t.DirID)
	if !ok {
		return t, dir, fiber.ErrForbidden
	}
	if !resourceAuthorizationFingerprintMatches(t.ResourceFingerprint, dir) {
		return t, dir, fiber.ErrForbidden
	}
	if tokenType == "download" && !dir.AllowDownload {
		return t, dir, fiber.ErrForbidden
	}
	if tokenType == "upload" && !dir.AllowUpload {
		return t, dir, fiber.ErrForbidden
	}
	return t, dir, nil
}

func htmlEscape(value string) string {
	replacer := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;", "'", "&#39;")
	return replacer.Replace(value)
}
