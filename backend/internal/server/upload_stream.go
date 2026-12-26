package server

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/fsutil"
	"filetrans-backend/internal/security"
	"filetrans-backend/internal/store"

	"github.com/gofiber/fiber/v2"
)

// Each admitted stream has exclusive use of one fixed-size buffer. Keep the
// existing read size, but avoid allocating 256 KiB for every file or part.
type uploadBuffer [256 * 1024]byte

var uploadBuffers = sync.Pool{New: func() any { return new(uploadBuffer) }}

func (b *uploadBuffer) release() {
	clear(b[:])
	uploadBuffers.Put(b)
}

// A host selection must already exist. Only standalone configurations may
// create their root lazily; recreating a missing selection changes its identity.
func (s *Server) prepareUploadRoot(dir config.Dir) error {
	if s.hostPrivateDir != "" {
		if !s.resourceRootCurrent(dir) {
			return fiber.ErrForbidden
		}
		return nil
	}
	if err := os.MkdirAll(dir.Path, 0755); err != nil {
		return friendlyPathError(err, "上传目录不存在或不可访问。")
	}
	return nil
}

func (s *Server) prepareUploadTarget(c *fiber.Ctx, dir config.Dir, rel string) (string, string, error) {
	if err := s.prepareUploadRoot(dir); err != nil {
		return "", "", err
	}
	targetDir, safeRel, err := fsutil.ResolveForCreate(dir.Path, rel)
	if err != nil {
		s.criticalAudit("illegal_access", s.clientIP(c), fmt.Sprintf("目录 %s 上传路径校验失败", dir.ID))
		return "", "", fiber.ErrBadRequest
	}
	if s.hostPrivateDir != "" && (targetDir != filepath.Join(dir.Path, filepath.FromSlash(safeRel)) || !s.resourceRootCurrent(dir)) {
		return "", "", fiber.ErrForbidden
	}
	if targetDir != dir.Path {
		if err := os.MkdirAll(targetDir, 0755); err != nil {
			return "", "", err
		}
	}
	if err := fsutil.EnsureInside(dir.Path, targetDir); err != nil {
		s.criticalAudit("illegal_access", s.clientIP(c), fmt.Sprintf("目录 %s 上传路径校验失败", dir.ID))
		return "", "", friendlyPathError(err, "上传目录不存在或不可访问。")
	}
	return targetDir, safeRel, nil
}

func (s *Server) saveRawUpload(c *fiber.Ctx, dir config.Dir, lease store.UploadLease, permitID string) (uploadResponse, error) {
	targetDir, safeRel, err := s.prepareUploadTarget(c, dir, lease.Path)
	if err != nil {
		return uploadResponse{}, err
	}
	body := c.Request().BodyStream()
	if body == nil {
		if lease.FileSize == 0 {
			body = bytes.NewReader(nil)
		} else {
			return uploadResponse{}, uploadStreamUnavailable()
		}
	}
	ownerType, ownerID := uploadLeaseOwner(lease)
	dst, size, err := s.saveRawUniqueAtomic(c, targetDir, safeRel, lease.FileName, body, lease.Source, ownerType, ownerID, permitID, uploadLeaseTransferID(lease.ID), dir.ID, lease.FileSize, lease.ResourceFingerprint)
	if err != nil {
		return uploadResponse{}, err
	}
	name := filepath.Base(dst)
	resp := uploadResponse{OK: true, FileName: name, Uploaded: 1, Files: []uploadedFile{{Name: name, Path: filepath.ToSlash(filepath.Join(safeRel, name)), Size: size}}}
	s.completeRawUpload(c, lease.ID, name, dir.ID, safeRel)
	return resp, nil
}

type streamUploadOptions struct {
	dir                     config.Dir
	rel                     string
	source                  string
	ownerType               string
	ownerID                 string
	permitID                string
	transferID              string
	requireTargetBeforeFile bool
	lease                   *store.UploadLease
	fixedFileName           string
	expectedSize            int64
	expectedFingerprint     string
}

// testMultipartBodyFallback is nil in production. Fiber's in-memory app.Test transport does not expose
// a request body stream, so package tests install a test-only reader without changing production routes.
var testMultipartBodyFallback func(*fiber.Ctx) io.Reader

func (s *Server) saveStreamingMultipart(c *fiber.Ctx, opts streamUploadOptions) (_ uploadResponse, resultErr error) {
	var leaseBody *leaseMultipartStream
	defer func() {
		// Do not drain a rejected part: the sender may have stopped writing.
		// Never reuse a connection with unconsumed request framing or epilogue.
		if resultErr != nil || leaseBody != nil && leaseBody.remaining != 0 {
			c.Context().SetConnectionClose()
		}
	}()
	if opts.permitID == "" {
		return uploadResponse{}, s.uploadAdmissionError(c, errUploadScopedCapacity)
	}
	if opts.dir.ID != "" && !opts.dir.AllowUpload {
		return uploadResponse{}, fiber.ErrForbidden
	}
	mediaType, params, err := mime.ParseMediaType(c.Get("Content-Type"))
	if err != nil || !strings.HasPrefix(mediaType, "multipart/") || params["boundary"] == "" {
		return uploadResponse{}, newCodedAPIError(fiber.StatusBadRequest, "upload_invalid_format", "上传请求格式不正确，请重新选择文件后再试。")
	}
	body := c.Request().BodyStream()
	if body == nil && testMultipartBodyFallback != nil {
		body = testMultipartBodyFallback(c)
	}
	if body == nil {
		return uploadResponse{}, uploadStreamUnavailable()
	}
	if opts.lease != nil {
		leaseBody = &leaseMultipartStream{Reader: body, remaining: int64(c.Request().Header.ContentLength()), closing: []byte("--" + params["boundary"] + "--")}
		body = leaseBody
	}
	reader := multipart.NewReader(body, params["boundary"])
	targetReady := false
	resolveTarget := func(rel string) (string, string, error) {
		if opts.dir.ID == "" {
			return "", "", fiber.NewError(fiber.StatusBadRequest, "请把 dirId 放在查询参数中，或放在文件字段之前。")
		}
		if !opts.dir.AllowUpload || opts.source == "session" && (!s.allowsUploadPath(opts.dir, rel) || !s.sessionResourceCurrent(c, opts.dir)) {
			return "", "", fiber.ErrForbidden
		}
		targetDir, safeRel, err := s.prepareUploadTarget(c, opts.dir, rel)
		targetReady = err == nil
		return targetDir, safeRel, err
	}
	targetDir, safeRel := "", ""
	if opts.dir.ID != "" {
		var err error
		targetDir, safeRel, err = resolveTarget(opts.rel)
		if err != nil {
			return uploadResponse{}, err
		}
	}
	resp := uploadResponse{OK: true}
	complete := false
	defer func() {
		if !complete && !resp.rollback.removePublished() {
			resultErr = errUploadRollbackUncertain
		}
	}()
	var total int64
	fileCount := 0
	for {
		part, err := reader.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			return uploadResponse{}, uploadReadFailed()
		}
		fieldName := part.FormName()
		fileName := part.FileName()
		if fileName == "" {
			value, err := s.readUploadField(part, &total)
			if err != nil {
				return uploadResponse{}, err
			}
			if fileCount > 0 && opts.requireTargetBeforeFile && (fieldName == "dirId" || fieldName == "path") {
				return uploadResponse{}, fiber.NewError(fiber.StatusBadRequest, "请把上传目录和路径放在请求参数中，不能放在文件内容之后。")
			}
			// Only a direct authenticated upload may choose its destination.
			// A public multipart request has no lease, but the token fixes both
			// the resource and its subdirectory, irrespective of form fields.
			if opts.source == "session" && opts.lease == nil {
				switch fieldName {
				case "dirId":
					if fileCount == 0 && c.Query("dirId") == "" {
						d, err := s.accessibleDir(c, strings.TrimSpace(string(value)))
						if err != nil {
							return uploadResponse{}, err
						}
						opts.dir = d
						opts.expectedFingerprint = resourceAuthorizationFingerprint(d)
						if err := s.bindUploadPermit(c, opts.permitID, d, opts.expectedFingerprint); err != nil {
							return uploadResponse{}, err
						}
						targetDir, safeRel, err = resolveTarget(opts.rel)
						if err != nil {
							return uploadResponse{}, err
						}
					}
				case "path":
					if fileCount == 0 && c.Query("path") == "" {
						opts.rel = string(value)
						if opts.dir.ID != "" {
							targetDir, safeRel, err = resolveTarget(opts.rel)
						}
						if err != nil {
							return uploadResponse{}, err
						}
					}
				}
			}
			continue
		}
		if !targetReady {
			return uploadResponse{}, fiber.NewError(fiber.StatusBadRequest, "请把上传目录和路径放在查询参数中，或放在文件字段之前。")
		}
		fileCount++
		if fileCount > s.cfg().Storage.UploadMaxFiles {
			return uploadResponse{}, fiber.NewError(fiber.StatusRequestEntityTooLarge, fmt.Sprintf("一次最多上传 %d 个文件", s.cfg().Storage.UploadMaxFiles))
		}
		if opts.fixedFileName != "" {
			fileName = opts.fixedFileName
		}
		safeName := fsutil.SafeName(fileName)
		if safeName == "" || !s.extensionAllowed(safeName) {
			return uploadResponse{}, fiber.NewError(fiber.StatusForbidden, "该文件扩展名不允许上传")
		}
		diskSize := opts.expectedSize
		if diskSize < 0 {
			diskSize = int64(c.Request().Header.ContentLength()) - total
			if diskSize < 0 {
				diskSize = mbToBytes(s.cfg().Storage.UploadMaxFileMB)
			}
		}
		if err := s.checkUploadDiskReserve(c, targetDir, diskSize); err != nil {
			return uploadResponse{}, err
		}
		validateTail := func(size int64) error {
			if opts.lease != nil {
				return s.validateLeaseMultipartTail(reader, total+size)
			}
			return nil
		}
		dst, size, err := s.savePartUniqueAtomic(c, targetDir, safeRel, safeName, part, opts, diskSize, &resp.rollback, validateTail)
		if err != nil {
			return uploadResponse{}, err
		}
		finalName := filepath.Base(dst)
		resp.Files = append(resp.Files, uploadedFile{Name: finalName, Path: filepath.ToSlash(filepath.Join(safeRel, finalName)), Size: size})
		if opts.lease != nil {
			break // Tail and aggregate size already validated before publication.
		}
		total += size
		if total > mbToBytes(s.cfg().Storage.UploadMaxMB) {
			return uploadResponse{}, fiber.NewError(fiber.StatusRequestEntityTooLarge, fmt.Sprintf("单次上传总量不能超过 %d MB", s.cfg().Storage.UploadMaxMB))
		}
	}
	if fileCount == 0 {
		return uploadResponse{}, fiber.ErrBadRequest
	}
	resp.Uploaded = len(resp.Files)
	_ = s.store.Audit("upload", s.clientIP(c), fmt.Sprintf("目录 %s，路径 %s，上传 %d 个文件", opts.dir.ID, displayPath(safeRel), resp.Uploaded))
	complete = true
	return resp, nil
}

func uploadCandidateName(name string, attempt int) string {
	if attempt > 0 {
		ext := filepath.Ext(name)
		name = fmt.Sprintf("%s-%d%s", strings.TrimSuffix(name, ext), attempt, ext)
	}
	// Old leases may predate SafeName's staging guard, and even a safe
	// .upload.tmp becomes a reserved .upload-1.tmp on collision.
	return fsutil.SafeName(name)
}

func (s *Server) savePartUniqueAtomic(c *fiber.Ctx, dir, rel, name string, part *multipart.Part, opts streamUploadOptions, diskSize int64, rollback *uploadRollback, validateTail func(int64) error) (string, int64, error) {
	expectedSize := opts.expectedSize
	maxBytes := mbToBytes(s.cfg().Storage.UploadMaxFileMB)
	if expectedSize >= 0 && expectedSize < maxBytes {
		maxBytes = expectedSize
	}
	if err := s.checkUploadDiskReserve(c, dir, diskSize); err != nil {
		return "", 0, err
	}
	if !s.resourceRootCurrent(opts.dir) {
		return "", 0, fiber.ErrForbidden
	}
	tmp, err := s.createUploadTemp(dir)
	if err != nil {
		return "", 0, err
	}
	defer tmp.discard()
	tmpName := tmp.path
	ctx, cancel := context.WithCancel(context.Background())
	id := opts.transferID
	if id == "" {
		id, _, _ = security.NewToken()
	}
	conn := c.Context().Conn()
	rec := &transferRecord{ID: id, Type: "upload", Status: transferActive, Source: opts.source, OwnerType: opts.ownerType, OwnerID: opts.ownerID, PermitID: opts.permitID, DirID: opts.dir.ID, Path: rel, FileName: name, TotalBytes: expectedSize, ClientIP: s.clientIP(c), Cancelable: true, TempPath: tmpName, cancel: func() {
		cancel()
		// 管理员取消必须能打断正在阻塞的 multipart 读取；仅取消自建 context 不足以唤醒 part.Read。
		_ = tmp.Close()
		if conn != nil {
			_ = conn.SetReadDeadline(time.Now())
			_ = conn.Close()
		}
	}}
	if err := s.registerUploadTransfer(c, rec, opts.expectedFingerprint); err != nil {
		cancel()
		return "", 0, err
	}
	defer func() {
		cancel()
		s.transfers.remove(id)
	}()

	buffer := uploadBuffers.Get().(*uploadBuffer)
	defer buffer.release()
	buf := buffer[:]
	var written int64
	for {
		select {
		case <-ctx.Done():
			_ = tmp.Close()
			return "", written, fiber.NewError(fiber.StatusRequestTimeout, "上传已取消。")
		case <-c.Context().Done():
			_ = tmp.Close()
			return "", written, fiber.NewError(fiber.StatusRequestTimeout, "上传连接已断开。")
		default:
		}
		n, readErr := part.Read(buf)
		if n > 0 {
			written += int64(n)
			if written > maxBytes {
				_ = tmp.Close()
				return "", written, fiber.NewError(fiber.StatusRequestEntityTooLarge, fmt.Sprintf("单个文件不能超过 %d MB", s.cfg().Storage.UploadMaxFileMB))
			}
			if _, err := tmp.Write(buf[:n]); err != nil {
				_ = tmp.Close()
				return "", written, err
			}
			now := time.Now()
			s.transfers.update(id, func(r *transferRecord) {
				deltaBytes := written - r.lastBytes
				deltaSeconds := now.Sub(r.lastSpeedAt).Seconds()
				if deltaSeconds > 0 {
					r.CurrentSpeedBps = int64(float64(deltaBytes) / deltaSeconds)
				}
				avgSeconds := now.Sub(r.StartedAt).Seconds()
				if avgSeconds > 0 {
					r.AverageSpeedBps = int64(float64(written) / avgSeconds)
				}
				r.TransferredBytes = written
				r.UpdatedAt = now
				r.lastBytes = written
				r.lastSpeedAt = now
			})
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			_ = tmp.Close()
			return "", written, uploadReadFailed()
		}
	}
	if expectedSize >= 0 && written != expectedSize {
		_ = tmp.Close()
		return "", written, uploadSizeMismatch()
	}
	if err := tmp.Chmod(0600); err != nil {
		_ = tmp.Close()
		return "", written, err
	}
	if err := tmp.Close(); err != nil {
		return "", written, err
	}
	if err := validateTail(written); err != nil {
		return "", written, err
	}
	parent := uploadParentInfo(dir)
	before, _ := tmp.guard.Stat()
	for i := 0; i < maxUploadNameAttempts; i++ {
		dst := filepath.Join(dir, uploadCandidateName(name, i))
		done, err := s.commitUploadCandidate(ctx, opts.permitID, opts.dir.ID, opts.expectedFingerprint, tmp, dst)
		if err != nil {
			return "", written, err
		}
		if done {
			rollback.record(tmp, dst, written, parent, before)
			return dst, written, nil
		}
	}
	return "", written, fiber.NewError(fiber.StatusConflict, "同名文件过多，请更换文件名后重试。")
}

func (s *Server) saveRawUniqueAtomic(c *fiber.Ctx, dir, rel, name string, reader io.Reader, source, ownerType, ownerID, permitID, transferID, dirID string, expectedSize int64, expectedFingerprint string) (string, int64, error) {
	if err := s.checkUploadDiskReserve(c, dir, expectedSize); err != nil {
		return "", 0, err
	}
	if s.hostPrivateDir != "" {
		current, ok := s.cfg().Dir(dirID)
		if !ok || !s.matchesResourceBinding(expectedFingerprint, current) {
			return "", 0, fiber.ErrForbidden
		}
	}
	tmp, err := s.createUploadTemp(dir)
	if err != nil {
		return "", 0, err
	}
	defer tmp.discard()
	tmpName := tmp.path
	ctx, cancel := context.WithCancel(context.Background())
	id := transferID
	if id == "" {
		id, _, _ = security.NewToken()
	}
	conn := c.Context().Conn()
	rec := &transferRecord{ID: id, Type: "upload", Status: transferActive, Source: source, OwnerType: ownerType, OwnerID: ownerID, PermitID: permitID, DirID: dirID, Path: rel, FileName: name, TotalBytes: expectedSize, ClientIP: s.clientIP(c), Cancelable: true, TempPath: tmpName, cancel: func() {
		cancel()
		_ = tmp.Close()
		if conn != nil {
			_ = conn.SetReadDeadline(time.Now())
			_ = conn.Close()
		}
	}}
	if err := s.registerUploadTransfer(c, rec, expectedFingerprint); err != nil {
		cancel()
		return "", 0, err
	}
	defer func() {
		cancel()
		s.transfers.remove(id)
	}()

	buffer := uploadBuffers.Get().(*uploadBuffer)
	defer buffer.release()
	buf := buffer[:]
	var written int64
	for {
		select {
		case <-ctx.Done():
			_ = tmp.Close()
			return "", written, fiber.NewError(fiber.StatusRequestTimeout, "上传已取消。")
		case <-c.Context().Done():
			_ = tmp.Close()
			return "", written, fiber.NewError(fiber.StatusRequestTimeout, "上传连接已断开。")
		default:
		}
		n, readErr := reader.Read(buf)
		if n > 0 {
			written += int64(n)
			if expectedSize >= 0 && written > expectedSize {
				_ = tmp.Close()
				return "", written, uploadSizeMismatch()
			}
			if written > mbToBytes(s.cfg().Storage.UploadMaxFileMB) {
				_ = tmp.Close()
				return "", written, fiber.NewError(fiber.StatusRequestEntityTooLarge, fmt.Sprintf("单个文件不能超过 %d MB", s.cfg().Storage.UploadMaxFileMB))
			}
			if _, err := tmp.Write(buf[:n]); err != nil {
				_ = tmp.Close()
				return "", written, err
			}
			now := time.Now()
			s.transfers.update(id, func(r *transferRecord) {
				deltaBytes := written - r.lastBytes
				deltaSeconds := now.Sub(r.lastSpeedAt).Seconds()
				if deltaSeconds > 0 {
					r.CurrentSpeedBps = int64(float64(deltaBytes) / deltaSeconds)
				}
				avgSeconds := now.Sub(r.StartedAt).Seconds()
				if avgSeconds > 0 {
					r.AverageSpeedBps = int64(float64(written) / avgSeconds)
				}
				r.TransferredBytes = written
				r.UpdatedAt = now
				r.lastBytes = written
				r.lastSpeedAt = now
			})
		}
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			_ = tmp.Close()
			return "", written, readErr
		}
	}
	if expectedSize >= 0 && written != expectedSize {
		_ = tmp.Close()
		return "", written, uploadSizeMismatch()
	}
	if err := tmp.Chmod(0600); err != nil {
		_ = tmp.Close()
		return "", written, err
	}
	if err := tmp.Close(); err != nil {
		return "", written, err
	}
	for i := 0; i < maxUploadNameAttempts; i++ {
		dst := filepath.Join(dir, uploadCandidateName(name, i))
		done, err := s.commitUploadCandidate(ctx, permitID, dirID, expectedFingerprint, tmp, dst)
		if err != nil {
			return "", written, err
		}
		if done {
			return dst, written, nil
		}
	}
	return "", written, fiber.NewError(fiber.StatusConflict, "同名文件过多，请更换文件名后重试。")
}

func (s *Server) extensionAllowed(name string) bool {
	ext := strings.ToLower(filepath.Ext(name))
	// 黑名单优先级高于白名单，确保危险扩展名不会因白名单误配而放行。
	cfg := s.cfg()
	for _, blocked := range cfg.Storage.BlockedExtensions {
		if ext == blocked {
			return false
		}
	}
	if len(cfg.Storage.AllowedExtensions) == 0 {
		return true
	}
	for _, allowed := range cfg.Storage.AllowedExtensions {
		if ext == allowed {
			return true
		}
	}
	return false
}
