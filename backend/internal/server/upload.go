package server

import (
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"time"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/fsutil"
	"filetrans-backend/internal/security"
	"filetrans-backend/internal/store"

	"github.com/gofiber/fiber/v2"
)

type uploadedFile struct {
	Name string `json:"name"`
	Path string `json:"path"`
	Size int64  `json:"size"`
}

type uploadResponse struct {
	FileName string         `json:"fileName,omitempty"`
	OK       bool           `json:"ok"`
	Uploaded int            `json:"uploaded"`
	Files    []uploadedFile `json:"files"`
	rollback uploadRollback
}

type uploadLeaseRequest struct {
	ResourceVersion string `json:"resourceVersion"`
	OperationID     string `json:"operationId"`
	DirID           string `json:"dirId"`
	Path            string `json:"path"`
	FileName        string `json:"fileName"`
	FileSize        int64  `json:"fileSize"`
}

type uploadLeaseResponse struct {
	OperationID    string    `json:"operationId,omitempty"`
	OperationToken string    `json:"operationToken,omitempty"`
	Lease          string    `json:"lease"`
	UploadURL      string    `json:"uploadUrl"`
	RawUploadURL   string    `json:"rawUploadUrl"`
	ExpiresAt      time.Time `json:"expiresAt"`
}

func (s *Server) uploadFiles(c *fiber.Ctx) error {
	if length := c.Request().Header.ContentLength(); length > 0 && int64(length) > mbToBytes(s.cfg().Storage.UploadMaxMB) {
		return fiber.NewError(fiber.StatusRequestEntityTooLarge, fmt.Sprintf("单次上传总量不能超过 %d MB", s.cfg().Storage.UploadMaxMB))
	}
	dirID := c.Query("dirId")
	rel := c.Query("path")
	var dir config.Dir
	var err error
	if dirID != "" {
		dir, err = s.accessibleDir(c, dirID)
		if err != nil {
			return err
		}
	}
	expectedFingerprint := ""
	if dir.ID != "" {
		expectedFingerprint = resourceAuthorizationFingerprint(dir)
	}
	permitID, err := s.acquireUploadPermit(c, dir.ID, expectedFingerprint, "session", fmt.Sprint(c.Locals("sessionID")))
	if err != nil {
		return err
	}
	defer s.transfers.releaseUploadPermit(permitID)
	resp, err := s.saveStreamingMultipart(c, streamUploadOptions{dir: dir, rel: rel, source: "session", ownerType: "session", ownerID: fmt.Sprint(c.Locals("sessionID")), permitID: permitID, requireTargetBeforeFile: c.Query("dirId") == "", expectedSize: -1, expectedFingerprint: expectedFingerprint})
	if err != nil {
		return err
	}
	return c.JSON(resp)
}

func (s *Server) allowsUploadPath(dir config.Dir, path string) bool {
	return dir.AllowUpload && (s.visitor == nil || dir.AllowDownload || path == "")
}

func (s *Server) createUploadLease(c *fiber.Ctx) error {
	sessionID := fmt.Sprint(c.Locals("sessionID"))
	if err := s.checkLeaseCreationRate(c, "session:"+sessionID, false); err != nil {
		return err
	}
	var in uploadLeaseRequest
	if err := c.BodyParser(&in); err != nil {
		return fiber.ErrBadRequest
	}
	dir, err := s.accessibleDir(c, in.DirID)
	if err != nil && in.ResourceVersion != "" {
		return newCodedAPIError(409, "resource_version_changed", "原共享位置已移除，请重新选择上传位置。")
	}
	if err != nil {
		return err
	}
	fingerprint := resourceAuthorizationFingerprint(dir)
	if in.ResourceVersion != "" && in.ResourceVersion != resourceVersion(fingerprint) {
		return newCodedAPIError(409, "resource_version_changed", "共享位置或权限已更改，请重新选择上传位置。")
	}
	if !s.allowsUploadPath(dir, in.Path) {
		return fiber.ErrForbidden
	}
	if in.FileSize < 0 || in.FileSize > mbToBytes(s.cfg().Storage.UploadMaxFileMB) || in.FileSize > mbToBytes(s.cfg().Storage.UploadMaxMB) {
		return fiber.NewError(fiber.StatusRequestEntityTooLarge, fmt.Sprintf("单个文件不能超过 %d MB", s.cfg().Storage.UploadMaxFileMB))
	}
	name := fsutil.SafeName(in.FileName)
	if name == "" || !s.extensionAllowed(name) {
		return fiber.NewError(fiber.StatusForbidden, "该文件扩展名不允许上传")
	}
	if err := s.prepareUploadRoot(dir); err != nil {
		return err
	}
	_, safeRel, err := fsutil.ResolveForCreate(dir.Path, in.Path)
	if err != nil {
		s.criticalAudit("illegal_access", s.clientIP(c), fmt.Sprintf("目录 %s 的上传路径校验失败", dir.ID))
		return fiber.ErrBadRequest
	}
	if err := s.checkUploadDiskReserve(c, dir.Path, in.FileSize); err != nil {
		return err
	}
	if !s.resourceRootCurrent(dir) {
		return fiber.ErrForbidden
	}
	plain, hash, err := security.NewToken()
	if err != nil {
		return err
	}
	now := time.Now()
	expiresAt := now.Add(time.Duration(s.cfg().Auth.UploadLeaseTTLSeconds) * time.Second)
	lease := store.UploadLease{Hash: hash, Source: "session", SessionID: sessionID, Role: fmt.Sprint(c.Locals("role")), DirID: dir.ID, Path: safeRel, FileName: name, FileSize: in.FileSize, ResourceFingerprint: fingerprint, ExpiresAt: expiresAt, CreatedAt: now, ClientIP: s.clientIP(c)}
	resp, err := s.issueResourceUploadLease(c, dir, nil, &lease, in.OperationID, plain)
	if err != nil {
		return err
	}
	s.criticalAudit("upload_lease_create", s.clientIP(c), fmt.Sprintf("目录 %s，路径 %s，文件 %s", dir.ID, displayPath(safeRel), name))
	return c.JSON(resp)
}

func (s *Server) issueResourceUploadLease(c *fiber.Ctx, dir config.Dir, token *store.Token, lease *store.UploadLease, operationID, plain string) (uploadLeaseResponse, error) {
	uploadURL, rawURL := "/api/files/upload-by-lease", "/api/files/upload-raw-by-lease"
	if token != nil {
		uploadURL, rawURL = "/t/"+url.PathEscape(c.Params("token"))+"/upload", "/t/upload-raw-by-lease"
	}
	var resp uploadLeaseResponse
	err := s.withLeaseAuthorization(c, dir, token, func() error {
		var issueErr error
		resp, issueErr = s.issueUploadLease(c, lease, operationID, plain, uploadURL, rawURL)
		return issueErr
	})
	return resp, err
}

func (s *Server) uploadByLease(c *fiber.Ctx) error {
	plain := bearerToken(c.Get("Authorization"))
	if plain == "" {
		return fiber.ErrUnauthorized
	}
	hash := security.HashToken(plain)
	now := time.Now()
	lease, err := s.store.UploadLeaseByHash(hash)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return fiber.ErrUnauthorized
		}
		return err
	}
	if lease.UsedAt.Valid || !now.Before(lease.ExpiresAt) {
		return fiber.ErrUnauthorized
	}
	if lease.Source == "" {
		lease.Source = "session"
	}
	if lease.Source != "session" {
		return fiber.ErrUnauthorized
	}
	dir, ok := s.cfg().Dir(lease.DirID)
	if !ok || !s.allowsUploadLease(dir, lease) {
		return fiber.ErrForbidden
	}
	if !s.matchesResourceBinding(lease.ResourceFingerprint, dir) {
		s.criticalAudit("upload_lease_resource_changed", s.clientIP(c), fmt.Sprintf("上传授权 #%d，目录 %s", lease.ID, lease.DirID))
		return fiber.NewError(fiber.StatusForbidden, "上传目标已变化，请重新开始上传。")
	}
	ownerType, ownerID := uploadLeaseOwner(lease)
	permitID, permitErr := s.acquireUploadPermit(c, dir.ID, lease.ResourceFingerprint, ownerType, ownerID)
	if permitErr == nil {
		defer s.transfers.releaseUploadPermit(permitID)
	}
	lease, err = s.startUploadLease(hash, permitID)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return fiber.ErrUnauthorized
		}
		return err
	}
	var savedName string
	defer func() { s.finishUploadLease(lease.ID, savedName) }()
	if permitErr != nil {
		s.criticalAudit("upload_lease_failed", s.clientIP(c), fmt.Sprint(lease.ID))
		return permitErr
	}
	dir, ok = s.cfg().Dir(lease.DirID)
	if !ok || !s.allowsUploadLease(dir, lease) || !s.matchesResourceBinding(lease.ResourceFingerprint, dir) {
		return fiber.ErrForbidden
	}
	resp, err := s.saveStreamingMultipart(c, streamUploadOptions{dir: dir, rel: lease.Path, source: "upload_lease", ownerType: ownerType, ownerID: ownerID, permitID: permitID, transferID: uploadLeaseTransferID(lease.ID), lease: &lease, fixedFileName: lease.FileName, expectedSize: lease.FileSize, expectedFingerprint: lease.ResourceFingerprint})
	if err != nil {
		s.criticalAudit("upload_lease_failed", s.clientIP(c), fmt.Sprint(lease.ID))
		return err
	}
	savedName = resp.Files[0].Name
	_ = s.store.Audit("upload_lease_use", s.clientIP(c), fmt.Sprintf("上传授权 #%d", lease.ID))
	return c.JSON(resp)
}

func (s *Server) uploadRawByLease(c *fiber.Ctx) error {
	resp, err := s.handleRawUploadByLease(c, "session")
	if err != nil {
		return err
	}
	return c.JSON(resp)
}

func (s *Server) handleRawUploadByLease(c *fiber.Ctx, wantSource string) (uploadResponse, error) {
	plain := bearerToken(c.Get("Authorization"))
	if plain == "" {
		return uploadResponse{}, fiber.ErrUnauthorized
	}
	hash := security.HashToken(plain)
	now := time.Now()
	lease, err := s.store.UploadLeaseByHash(hash)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return uploadResponse{}, fiber.ErrUnauthorized
		}
		return uploadResponse{}, err
	}
	if lease.Source == "" {
		lease.Source = "session"
	}
	if lease.Source != wantSource || lease.UsedAt.Valid || !now.Before(lease.ExpiresAt) {
		return uploadResponse{}, fiber.ErrUnauthorized
	}
	dir, ok := s.cfg().Dir(lease.DirID)
	if !ok || !s.allowsUploadLease(dir, lease) {
		return uploadResponse{}, fiber.ErrForbidden
	}
	if !s.matchesResourceBinding(lease.ResourceFingerprint, dir) {
		s.criticalAudit("upload_lease_resource_changed", s.clientIP(c), fmt.Sprintf("上传授权 #%d，目录 %s", lease.ID, lease.DirID))
		return uploadResponse{}, fiber.NewError(fiber.StatusForbidden, "上传目标已变化，请重新开始上传。")
	}
	contentLength := int64(c.Request().Header.ContentLength())
	if contentLength < 0 {
		return uploadResponse{}, fiber.NewError(fiber.StatusLengthRequired, "无法确定文件大小，请重新选择文件后再试。")
	}
	if contentLength != lease.FileSize {
		return uploadResponse{}, uploadSizeMismatch()
	}
	currentDir := dir
	ownerType, ownerID := uploadLeaseOwner(lease)
	permitID, permitErr := s.acquireUploadPermit(c, currentDir.ID, lease.ResourceFingerprint, ownerType, ownerID)
	if permitErr == nil {
		defer s.transfers.releaseUploadPermit(permitID)
	}
	lease, err = s.startUploadLease(hash, permitID)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return uploadResponse{}, fiber.ErrUnauthorized
		}
		return uploadResponse{}, err
	}
	published := false
	defer func() {
		if !published {
			s.finishUploadLease(lease.ID, "")
		}
	}()
	if permitErr != nil {
		s.criticalAudit("upload_lease_failed", s.clientIP(c), fmt.Sprint(lease.ID))
		return uploadResponse{}, permitErr
	}
	currentDir, ok = s.cfg().Dir(lease.DirID)
	if !ok || !s.allowsUploadLease(currentDir, lease) || !s.matchesResourceBinding(lease.ResourceFingerprint, currentDir) {
		return uploadResponse{}, fiber.ErrForbidden
	}
	if wantSource == "public_token" {
		if !lease.TokenID.Valid {
			return uploadResponse{}, fiber.ErrUnauthorized
		}
		reservedToken, err := s.store.ReserveUploadQuota(lease, s.tokenUploadMaxBytes())
		if err != nil {
			if errors.Is(err, store.ErrTokenUploadLimitExceeded) {
				s.criticalAudit("token_upload_denied", s.clientIP(c), fmt.Sprintf("上传授权 #%d 对应的分享链接剩余容量不足", lease.ID))
				return uploadResponse{}, fiber.NewError(fiber.StatusRequestEntityTooLarge, "此上传链接的剩余容量不足。")
			}
			return uploadResponse{}, fiber.ErrForbidden
		}
		currentDir, ok = s.cfg().Dir(lease.DirID)
		if !ok || !currentDir.AllowUpload || reservedToken.DirID != lease.DirID || reservedToken.Path != lease.Path || !s.matchesPublicBinding(lease.ResourceFingerprint, currentDir) || reservedToken.ResourceFingerprint != lease.ResourceFingerprint {
			return uploadResponse{}, fiber.ErrForbidden
		}
	}
	resp, err := s.saveRawUpload(c, currentDir, lease, permitID)
	if err != nil {
		s.criticalAudit("upload_lease_failed", s.clientIP(c), fmt.Sprint(lease.ID))
		return uploadResponse{}, err
	}
	// Raw validates both Content-Length and written bytes against the lease.
	// The reservation is exact; never delete a published file to adjust quota.
	published = true
	return resp, nil
}

func (s *Server) allowsUploadLease(dir config.Dir, lease store.UploadLease) bool {
	return s.allowsUploadPath(dir, lease.Path) && allowsLeaseOwner(dir, lease.Source, lease.Role, lease.UserID)
}

func uploadLeaseTransferID(id int64) string {
	return fmt.Sprintf("upload-lease-%d", id)
}

func uploadLeaseOwner(lease store.UploadLease) (string, string) {
	if lease.Source == "public_token" && lease.TokenID.Valid {
		return "token", strconv.FormatInt(lease.TokenID.Int64, 10)
	}
	return "session", lease.SessionID
}
