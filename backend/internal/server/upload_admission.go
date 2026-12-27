package server

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"time"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/fsutil"
	"filetrans-backend/internal/security"

	"github.com/gofiber/fiber/v2"
)

func (s *Server) registerUploadTransfer(c *fiber.Ctx, rec *transferRecord, expectedFingerprint string) error {
	if s.beforeUploadTransferRegister != nil {
		s.beforeUploadTransferRegister()
	}
	s.transferGateMu.RLock()
	defer s.transferGateMu.RUnlock()
	currentDir, ok := s.cfg().Dir(rec.DirID)
	if !ok || !s.matchesUploadBinding(rec.OwnerType, expectedFingerprint, currentDir) {
		return fiber.NewError(fiber.StatusForbidden, "上传位置已变化，请重新开始上传。")
	}
	if !s.transfers.hasBoundUploadPermit(rec.PermitID, rec.DirID, expectedFingerprint) {
		return s.uploadAdmissionError(c, errUploadScopedCapacity)
	}
	s.transfers.add(rec)
	return nil
}

func (s *Server) matchesUploadBinding(ownerType, fingerprint string, dir config.Dir) bool {
	return dir.AllowUpload && (ownerType != "token" || dir.AccountAccess == nil) && s.matchesResourceBinding(fingerprint, dir)
}

func (s *Server) acquireUploadPermit(c *fiber.Ctx, dirID, expectedFingerprint, ownerType, ownerID string) (string, error) {
	id, _, err := security.NewToken()
	if err != nil {
		return "", err
	}
	conn := c.Context().Conn()
	permit := &uploadPermit{ID: id, DirID: dirID, ResourceFingerprint: expectedFingerprint, OwnerType: ownerType, OwnerID: ownerID, cancel: func() {
		if conn != nil {
			_ = conn.SetReadDeadline(time.Now())
			_ = conn.Close()
		}
	}}
	if generation, ok := c.Locals("totpGeneration").(uint64); ok {
		permit.totpGeneration = &generation
	}
	s.transferGateMu.RLock()
	defer s.transferGateMu.RUnlock()
	if s.runtime != nil && s.runtime.forceStop {
		return "", fiber.ErrServiceUnavailable
	}
	if dirID != "" {
		currentDir, ok := s.cfg().Dir(dirID)
		if !ok || !s.matchesUploadBinding(ownerType, expectedFingerprint, currentDir) {
			return "", fiber.NewError(fiber.StatusForbidden, "上传位置已变化，请重新开始上传。")
		}
	}
	limits := s.cfg().Abuse.Uploads
	if err := s.transfers.tryAcquireUploadPermit(permit, uploadAdmissionLimits{Global: limits.Global, PerResource: limits.PerResource, PerSession: limits.PerSession, PerToken: limits.PerToken}); err != nil {
		return "", s.uploadAdmissionError(c, err)
	}
	return id, nil
}

func (s *Server) bindUploadPermit(c *fiber.Ctx, permitID string, dir config.Dir, expectedFingerprint string) error {
	s.transferGateMu.RLock()
	defer s.transferGateMu.RUnlock()
	currentDir, ok := s.cfg().Dir(dir.ID)
	if !ok || !s.canAccessResource(c, currentDir) || !currentDir.AllowUpload || !s.matchesResourceBinding(expectedFingerprint, currentDir) {
		return fiber.NewError(fiber.StatusForbidden, "上传位置已变化，请重新开始上传。")
	}
	if err := s.transfers.bindUploadPermit(permitID, dir.ID, expectedFingerprint, s.cfg().Abuse.Uploads.PerResource); err != nil {
		return s.uploadAdmissionError(c, err)
	}
	return nil
}

func (s *Server) uploadAdmissionError(c *fiber.Ctx, err error) error {
	c.Set("Retry-After", "5")
	if errors.Is(err, errUploadGlobalCapacity) {
		return newCodedAPIError(fiber.StatusServiceUnavailable, "upload_capacity_exhausted", "同时上传的任务已达上限，请稍后重试。")
	}
	return newCodedAPIError(fiber.StatusTooManyRequests, "upload_concurrency_limited", "同时上传的任务已达上限，请稍后重试。")
}

func (s *Server) commitUploadCandidate(ctx context.Context, permitID, dirID, expectedFingerprint string, tmp *uploadTemp, destinationPath string) (bool, error) {
	if s.beforeUploadFinalCommit != nil {
		s.beforeUploadFinalCommit()
	}
	stagingPath := tmp.path
	s.transferGateMu.RLock()
	defer s.transferGateMu.RUnlock()
	if s.runtime != nil && s.runtime.forceStop {
		return false, fiber.ErrServiceUnavailable
	}
	if ctx != nil {
		select {
		case <-ctx.Done():
			return false, fiber.NewError(fiber.StatusRequestTimeout, "上传已取消。")
		default:
		}
	}
	permit, bound := s.transfers.boundUploadPermit(permitID, dirID, expectedFingerprint)
	if !bound {
		return false, fiber.NewError(fiber.StatusForbidden, "上传位置已变化，请重新开始上传。")
	}
	// Direct multipart uploads have no lease in SQLite to revoke.
	if permit.totpGeneration != nil && *permit.totpGeneration != s.totpGeneration.Load() {
		return false, fiber.ErrUnauthorized
	}
	currentDir, ok := s.cfg().Dir(dirID)
	if !ok || !s.matchesUploadBinding(permit.OwnerType, expectedFingerprint, currentDir) {
		return false, fiber.NewError(fiber.StatusForbidden, "上传位置已变化，请重新开始上传。")
	}
	// Recheck both the selection and pinned file after any durable
	// authorization work, immediately before each no-replace operation.
	publish := func() (bool, error) {
		if !s.resourceRootCurrent(currentDir) || !sameUploadFile(stagingPath, tmp.info) {
			return false, fiber.ErrForbidden
		}
		return promoteUploadNoReplace(stagingPath, destinationPath)
	}
	leaseID := permit.leaseID
	if leaseID == 0 {
		if permit.OwnerType == "token" {
			// Revocation/deletion and promotion share transferGateMu. Recheck
			// every file (including collision retries) against the reservation.
			rel, err := s.store.MultipartUploadTarget(permitID, permit.OwnerID, dirID, expectedFingerprint)
			if err != nil {
				if errors.Is(err, sql.ErrNoRows) {
					return false, fiber.ErrForbidden
				}
				return false, err
			}
			target, _, err := fsutil.ResolveForCreate(currentDir.Path, rel)
			if err != nil || filepath.Dir(destinationPath) != target || filepath.Dir(stagingPath) != target {
				return false, fiber.ErrForbidden
			}
		}
		return publish()
	}
	// Skip known collisions without a pair of durable writes per candidate.
	// The no-replace primitive below is still the only publication authority.
	if _, err := os.Lstat(destinationPath); err == nil {
		return false, nil
	}
	if err := s.store.BeginUploadCommit(leaseID); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return false, fiber.ErrForbidden
		}
		return false, err
	}
	done, err := publish()
	if done {
		s.transfers.markLeasePublished(permitID, leaseID)
	} else if resetErr := s.store.UploadNotPublished(leaseID); resetErr != nil {
		return false, resetErr
	}
	return done, err
}

func (s *Server) checkUploadDiskReserve(c *fiber.Ctx, path string, declaredSize int64) error {
	checker := s.availableDiskSpace
	if checker == nil {
		checker = fsutil.AvailableDiskSpace
	}
	available, total, err := checker(path)
	if err != nil || total == 0 || available > total {
		c.Set("Retry-After", "60")
		return newCodedAPIError(fiber.StatusServiceUnavailable, "storage_reserve_unavailable", "存储空间暂时不可用，请稍后重试。")
	}
	storage := s.cfg().Storage
	reserveMB := saturatingUintMultiply(uint64(storage.MinFreeMB), 1024*1024)
	percentReserve := uint64(0)
	if storage.MinFreePercent > 0 {
		percent := uint64(storage.MinFreePercent)
		percentReserve = total/100*percent + total%100*percent/100
	}
	reserve := reserveMB
	if percentReserve > reserve {
		reserve = percentReserve
	}
	declared := uint64(0)
	if declaredSize > 0 {
		declared = uint64(declaredSize)
	}
	if available < reserve || declared > available-reserve {
		c.Set("Retry-After", "60")
		return newCodedAPIError(fiber.StatusServiceUnavailable, "storage_reserve_unavailable", "存储空间不足，无法开始上传。")
	}
	return nil
}

func saturatingUintMultiply(left, right uint64) uint64 {
	if left == 0 || right == 0 {
		return 0
	}
	if left > ^uint64(0)/right {
		return ^uint64(0)
	}
	return left * right
}
