package server

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/fsutil"

	"github.com/gofiber/fiber/v2"
)

type fileListResponse struct {
	Dir            string         `json:"dir"`
	Path           string         `json:"path"`
	Entries        []fsutil.Entry `json:"entries"`
	CanUpload      bool           `json:"canUpload"`
	CanDownload    bool           `json:"canDownload"`
	Page           int64          `json:"page"`
	PageSize       int64          `json:"pageSize"`
	HasMore        bool           `json:"hasMore"`
	Truncated      bool           `json:"truncated"`
	TotalKnown     bool           `json:"totalKnown"`
	Total          *int64         `json:"total"`
	ScannedEntries int            `json:"scannedEntries"`
	ScanLimit      int            `json:"scanLimit"`
}

func (s *Server) listFiles(c *fiber.Ctx) error {
	dir, err := s.dirFromQuery(c)
	if err != nil {
		return err
	}
	cfg := s.cfg()
	page, err := parseListingPage(c, cfg.Storage.DirectoryListMaxPageSize, cfg.Storage.DirectoryListScanLimit, true)
	if err != nil {
		return err
	}
	if c.Locals("role") != "admin" && !dir.AllowDownload && (dir.AllowUpload || s.visitor != nil) {
		// A drop box has a virtual empty root. Never probe its contents or
		// disclose whether a proposed subdirectory exists.
		if !dir.AllowUpload || c.Query("path") != "" {
			return fiber.ErrForbidden
		}
		total := int64(0)
		return c.JSON(fileListResponse{
			Dir: dir.ID, Entries: []fsutil.Entry{}, CanUpload: true, CanDownload: false,
			Page: page.Page, PageSize: page.PageSize, TotalKnown: true, Total: &total, ScanLimit: cfg.Storage.DirectoryListScanLimit,
		})
	}
	if isFileResource(dir) {
		if err := validateFileResourceListPath(dir, c.Query("path")); err != nil {
			s.criticalAudit("illegal_access", s.clientIP(c), fmt.Sprintf("单文件资源 %s 路径校验失败", dir.ID))
			return err
		}
		entry, err := fileResourceEntry(dir)
		if err != nil {
			return err
		}
		if !s.resourceRootCurrent(dir) || !s.sessionResourceCurrent(c, dir) {
			return fiber.ErrForbidden
		}
		entries := []fsutil.Entry{}
		if page.Page == 1 {
			entries = append(entries, entry)
		}
		total := int64(1)
		_ = s.store.Audit("file_list", s.clientIP(c), fmt.Sprintf("单文件资源 %s", dir.ID))
		return c.JSON(fileListResponse{Dir: dir.ID, Path: "", Entries: entries, CanUpload: false, CanDownload: dir.AllowDownload, Page: page.Page, PageSize: page.PageSize, HasMore: false, TotalKnown: true, Total: &total, ScannedEntries: 1, ScanLimit: cfg.Storage.DirectoryListScanLimit})
	}
	result, err := fsutil.ListDirectory(dir.Path, c.Query("path"), fsutil.ListOptions{ScanLimit: cfg.Storage.DirectoryListScanLimit, Page: page.Page, PageSize: page.PageSize, OpenDir: s.openDirectory})
	if err != nil {
		if errors.Is(err, fsutil.ErrPageOutOfRange) {
			return mapListingError(err)
		}
		s.criticalAudit("illegal_access", s.clientIP(c), fmt.Sprintf("目录 %s 列表路径校验失败", dir.ID))
		return friendlyPathError(err, "路径不存在，请检查路径或返回上级目录。")
	}
	if !s.resourceRootCurrent(dir) || !s.sessionResourceCurrent(c, dir) {
		return fiber.ErrForbidden
	}
	if !dir.AllowDownload {
		for i := range result.Entries {
			result.Entries[i].Downloadable = false
		}
	}
	_, safePath, _ := fsutil.Resolve(dir.Path, c.Query("path"))
	_ = s.store.Audit("file_list", s.clientIP(c), fmt.Sprintf("目录 %s，路径 %s", dir.ID, displayPath(safePath)))
	return c.JSON(fileListResponse{Dir: dir.ID, Path: safePath, Entries: result.Entries, CanUpload: dir.AllowUpload, CanDownload: dir.AllowDownload, Page: result.Page, PageSize: result.PageSize, HasMore: result.HasMore, Truncated: result.Truncated, TotalKnown: result.TotalKnown, Total: result.Total, ScannedEntries: result.ScannedEntries, ScanLimit: result.ScanLimit})
}

// Directory scans and file checks can outlive a configuration change.
func (s *Server) sessionResourceCurrent(c *fiber.Ctx, expected config.Dir) bool {
	current, ok := s.cfg().Dir(expected.ID)
	return ok && sameResourceAuthorization(expected, current) && s.canAccessResource(c, current)
}

func isFileResource(dir config.Dir) bool {
	return dir.Type == config.ResourceFile
}

func fileResourceEntry(dir config.Dir) (fsutil.Entry, error) {
	info, err := os.Stat(dir.Path)
	if err != nil || !info.Mode().IsRegular() {
		return fsutil.Entry{}, fiber.ErrNotFound
	}
	name := filepath.Base(dir.Path)
	return fsutil.Entry{Name: name, IsDir: false, Size: info.Size(), ModifiedAt: info.ModTime().Format(time.RFC3339), Path: name, Type: "file", MetadataKnown: true, Downloadable: dir.AllowDownload}, nil
}

func validateFileResourceListPath(dir config.Dir, rel string) error {
	safeRel, err := fsutil.CleanRel(rel)
	if err != nil {
		return friendlyPathError(err, "路径不存在，请检查路径或返回上级目录。")
	}
	if safeRel == "" || safeRel == filepath.Base(dir.Path) {
		return nil
	}
	return fiber.NewError(fiber.StatusNotFound, "单文件资源没有子目录，请返回资源根路径。")
}

func friendlyPathError(err error, missingMessage string) error {
	// 把底层文件系统错误翻译成前端可直接展示的中文提示，同时保留非法路径的 400 语义。
	if errors.Is(err, fsutil.ErrUnsafePath) {
		return fiber.NewError(fiber.StatusBadRequest, "路径不合法，请不要使用绝对路径或 ..。")
	}
	if errors.Is(err, os.ErrNotExist) {
		return fiber.NewError(fiber.StatusNotFound, missingMessage)
	}
	return err
}
