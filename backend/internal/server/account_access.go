package server

import (
	"errors"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/fsutil"
	"filetrans-backend/internal/store"

	"github.com/gofiber/fiber/v2"
)

// ResolveAccountAccess runs against the currently saved item, not a form
// snapshot. Old clients omit the field, including when editing another item.
// Only an explicit switch to all removes a restriction.
func ResolveAccountAccess(previous, request *config.AccountAccess, validate func([]string) error) (*config.AccountAccess, error) {
	if request == nil {
		return config.NormalizeAccountAccess(previous)
	}
	if request.Mode == "all" && len(request.Members) == 0 {
		return nil, nil
	}
	next, err := config.NormalizeAccountAccess(request)
	if err != nil || next == nil {
		return nil, newCodedAPIError(fiber.StatusBadRequest, "invalid_account_access", "请至少选择一个可用的个人账号。")
	}
	// Removing someone or renaming a share must not require restoring an
	// account that has since been disabled or deleted.
	added := addedMembers(previous, next)
	if len(added) != 0 {
		if err := validate(added); err != nil {
			if errors.Is(err, store.ErrAccountKeysUnavailable) {
				return nil, newCodedAPIError(fiber.StatusConflict, "account_upgrade_required", "请先开启一次共享，升级账号数据后再选择账号。")
			}
			return nil, newCodedAPIError(fiber.StatusConflict, "account_selection_changed", "无法确认所选账号是否可用，请刷新账号列表后重新选择。")
		}
	}
	return next, nil
}

func addedMembers(previous, next *config.AccountAccess) []string {
	var added []string
	for _, key := range next.Members {
		if previous == nil || !slices.Contains(previous.Members, key) {
			added = append(added, key)
		}
	}
	return added
}

func (s *Server) canAccessResource(c *fiber.Ctx, dir config.Dir) bool {
	if generation, ok := c.Locals("totpGeneration").(uint64); ok && generation != s.totpGeneration.Load() {
		return false
	}
	a := dir.AccountAccess
	if a == nil || c.Locals("role") == "admin" {
		return true
	}
	// Session lookup supplies the persistent personal account key. Shared
	// guest, TOTP and visitor sessions do not identify an individual.
	key, _ := c.Locals("accountKey").(string)
	id, _ := c.Locals("userID").(int64)
	return s.visitor == nil && c.Locals("authMethod") == "account" && id > 0 && key != "" &&
		a.Mode == "selected" && slices.Contains(a.Members, key)
}

// An unrestricted parent would still list a restricted child. Reject such
// combinations at save *and* startup, including aliases and either order.
func validateAccessOverlap(resources []config.Dir) error {
	if !slices.ContainsFunc(resources, func(d config.Dir) bool { return d.AccountAccess != nil }) {
		return nil
	}
	conflict := newCodedAPIError(fiber.StatusConflict, "account_access_overlap", "这个位置与另一项共享重叠。请为它们设置相同的访问范围，或移除其中一项。")
	roots := make(map[string]*config.AccountAccess, len(resources))
	for _, dir := range resources {
		path, err := fsutil.Canonical(dir.Path)
		if err != nil {
			return newCodedAPIError(fiber.StatusBadRequest, "account_access_path", "无法确认共享位置是否重叠，请检查文件和文件夹路径。")
		}
		if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
			path = strings.ToLower(path)
		}
		if other, ok := roots[path]; ok && !config.SameAccountAccess(other, dir.AccountAccess) {
			return conflict
		}
		roots[path] = dir.AccountAccess
	}
	for path, access := range roots {
		for parent := filepath.Dir(path); parent != path; parent = filepath.Dir(path) {
			if other, ok := roots[parent]; ok && !config.SameAccountAccess(other, access) {
				return conflict
			}
			path = parent
		}
	}
	return nil
}
