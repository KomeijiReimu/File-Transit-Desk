package server

import (
	"database/sql"
	"errors"
	"fmt"
	"log"
	"regexp"
	"time"

	"filetrans-backend/internal/security"
	"filetrans-backend/internal/store"

	"github.com/gofiber/fiber/v2"
)

var uploadOperationID = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)

func (s *Server) issueUploadLease(c *fiber.Ctx, lease *store.UploadLease, id, plain, uploadURL, rawURL string) (uploadLeaseResponse, error) {
	var resp uploadLeaseResponse
	if id == "" {
		generated, _, err := security.NewToken()
		if err != nil {
			return resp, err
		}
		id = generated
	} else if !uploadOperationID.MatchString(id) {
		return resp, fiber.ErrBadRequest
	}
	credential, hash, err := security.NewToken()
	if err != nil {
		return resp, err
	}
	// The client ID is not a capability. Scope it to the issuing principal;
	// bind retries to the exact sanitized destination and declared file size.
	kind, owner := uploadLeaseOwner(*lease)
	lease.OperationKey = security.HashToken(fmt.Sprintf("%q:%q:%q", kind, owner, id))
	lease.OperationTarget = security.HashToken(fmt.Sprintf("%q:%q:%q:%q:%d", lease.DirID, lease.ResourceFingerprint, lease.Path, lease.FileName, lease.FileSize))
	lease.OperationTokenHash = hash
	limits := s.cfg().Abuse.Creation
	if err := s.store.CreateUploadLeaseLimited(lease, limits.MaxOutstandingLeasesTotal, limits.MaxOutstandingLeasesOwner); err != nil {
		if errors.Is(err, store.ErrUploadOperationConflict) {
			return resp, newCodedAPIError(fiber.StatusConflict, "upload_operation_conflict", "请先确认上次上传的结果，避免重复上传。")
		}
		return resp, s.creationStoreError(c, err)
	}
	return uploadLeaseResponse{Lease: plain, UploadURL: uploadURL, RawUploadURL: rawURL, ExpiresAt: lease.ExpiresAt, OperationID: id, OperationToken: credential}, nil
}

func (s *Server) startUploadLease(hash, permitID string) (store.UploadLease, error) {
	// A cancellation that wins the database CAS must also find the permit if
	// redemption won first, even when the body has not started streaming yet.
	s.transferGateMu.RLock()
	defer s.transferGateMu.RUnlock()
	if s.runtime != nil && s.runtime.forceStop {
		return store.UploadLease{}, fiber.ErrServiceUnavailable
	}
	lease, err := s.store.ReserveUploadLease(hash, time.Now())
	if err == nil && permitID != "" {
		s.transfers.attachUploadLease(permitID, lease.ID)
	}
	return lease, err
}

func (s *Server) finishUploadLease(id int64, name string) {
	if err := s.store.FinishUploadOperation(id, name); err != nil {
		// Never treat a lost completion acknowledgement as a failed publication.
		// The durable committing fence still prevents replay after a restart.
		log.Printf("[ERROR] upload lease #%d: cannot persist final state: %v", id, err)
	}
}

func (s *Server) completeRawUpload(c *fiber.Ctx, id int64, name, dirID, safeRel string) {
	uploadDetail := fmt.Sprintf("目录 %s，路径 %s，上传 1 个文件", dirID, displayPath(safeRel))
	useDetail := fmt.Sprintf("上传授权 #%d", id)
	if err := s.store.CompleteRawUpload(id, name, s.clientIP(c), uploadDetail, useDetail); err != nil {
		// The no-replace publication already succeeded. Keep the successful raw
		// response even if SQLite cannot confirm the receipt and audit transaction.
		log.Printf("[ERROR] upload lease #%d: cannot persist receipt and audit: %v", id, err)
		if err := s.store.MarkUploadCommitUnknown(id); err != nil {
			log.Printf("[ERROR] upload lease #%d: cannot mark uncertain publication: %v", id, err)
		}
	}
}

func (s *Server) uploadOperation(c *fiber.Ctx) error {
	plain := bearerToken(c.Get(fiber.HeaderAuthorization))
	if plain == "" {
		return fiber.ErrUnauthorized
	}
	hash := security.HashToken(plain)
	op, err := s.store.UploadOperation(hash)
	if err == nil && c.Method() == fiber.MethodPost && (op.State == "ready" || op.State == "uploading") {
		err = s.store.CancelUploadOperation(op.LeaseID)
		switch {
		case err == nil:
			s.transferGateMu.Lock()
			s.transfers.cancelUploadLease(op.LeaseID)
			s.transferGateMu.Unlock()
			op.State = "cancelled"
		case errors.Is(err, sql.ErrNoRows):
			// A publisher or another cancellation won. Report the winner, not
			// the stale snapshot or a fabricated cancellation acknowledgement.
			op, err = s.store.UploadOperation(hash)
		}
	}
	if errors.Is(err, sql.ErrNoRows) {
		return fiber.ErrUnauthorized
	}
	if err != nil {
		return err
	}
	return c.JSON(op)
}
