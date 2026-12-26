package server

import (
	"io"
	"os"
	"path/filepath"
	"strings"

	"filetrans-backend/internal/filepreview"

	"github.com/gofiber/fiber/v2"
)

// This endpoint only returns derived content. In particular a grid of photos
// must not create download leases, consume public links or fetch originals.
func (s *Server) previewFile(c *fiber.Ctx) error {
	dir, err := s.dirFromQuery(c)
	if err != nil {
		return err
	}
	if !dir.AllowDownload {
		return fiber.ErrForbidden
	}
	fingerprint := s.checkedResourceFingerprint(dir)
	if fingerprint == "" || c.Query("resourceVersion") != resourceVersion(fingerprint) {
		return fiber.ErrConflict
	}
	select {
	case s.previewSlots <- struct{}{}:
		defer func() { <-s.previewSlots }()
	default:
		return fiber.ErrTooManyRequests
	}
	full, rel, info, err := s.resolveDownloadFile(dir, c.Query("path"))
	if err != nil {
		return err
	}
	kind := c.Query("kind")
	ext := strings.ToLower(filepath.Ext(full))
	limit := previewInputLimit(kind, ext)
	if limit == 0 || info.Size() <= 0 || info.Size() > limit {
		return fiber.ErrUnsupportedMediaType
	}
	result, err := s.decodePreview(full, info, kind, ext)
	if err != nil {
		return err
	}
	if _, _, err := s.revalidateDownloadFile(dir, rel, info); err != nil {
		return err
	}
	// A preview is not a transfer already in progress. Recheck the session
	// and the selected resource after decoding, including account changes.
	return s.auth(func(c *fiber.Ctx) error {
		if !s.sessionResourceCurrent(c, dir) || !s.matchesResourceBinding(fingerprint, dir) {
			return fiber.ErrForbidden
		}
		c.Set("X-Content-Type-Options", "nosniff")
		return c.JSON(result)
	})(c)
}

func (s *Server) decodePreview(path string, info os.FileInfo, kind, ext string) (any, error) {
	s.previewDecodeMu.Lock()
	defer s.previewDecodeMu.Unlock()
	data, err := readPreviewInput(path, info)
	if err != nil {
		return nil, downloadFileSafetyError(errDownloadFileChanged)
	}
	if kind == "thumbnail" {
		image, err := filepreview.Thumbnail(data, ext)
		if err != nil {
			return nil, fiber.ErrUnsupportedMediaType
		}
		return fiber.Map{"jpeg": image}, nil
	}
	document, err := filepreview.ReadOffice(data, ext)
	if err != nil {
		return nil, fiber.ErrUnsupportedMediaType
	}
	return document, nil
}

func previewInputLimit(kind, ext string) int64 {
	switch kind {
	case "thumbnail":
		switch ext {
		case ".png", ".jpg", ".jpeg", ".gif":
			return 8 << 20
		}
	case "document":
		switch ext {
		case ".docx", ".xlsx", ".pptx":
			return 4 << 20
		}
	}
	return 0
}

func readPreviewInput(path string, expected os.FileInfo) ([]byte, error) {
	file, err := openDownloadFile(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || !os.SameFile(expected, info) || expected.Size() != info.Size() || !expected.ModTime().Equal(info.ModTime()) {
		return nil, errDownloadFileChanged
	}
	buf := make([]byte, info.Size())
	_, err = io.ReadFull(file, buf)
	return buf, err
}
