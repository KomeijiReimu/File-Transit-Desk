package server

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/fsutil"

	"github.com/gofiber/fiber/v2"
)

func changedResourceIDs(oldResources, newResources []config.Dir) []string {
	newByID := map[string]config.Dir{}
	for _, resource := range newResources {
		newByID[resource.ID] = resource
	}
	changed := make([]string, 0)
	for _, old := range oldResources {
		current, ok := newByID[old.ID]
		if !ok || !sameResourceAuthorization(old, current) {
			changed = append(changed, old.ID)
		}
	}
	return changed
}

func sameResourceAuthorization(left, right config.Dir) bool {
	return left.ID == right.ID && left.Type == right.Type && left.Path == right.Path && left.AllowDownload == right.AllowDownload && left.AllowUpload == right.AllowUpload &&
		config.SameAccountAccess(left.AccountAccess, right.AccountAccess)
}

func invalidResourcePathTextError() error {
	return newCodedAPIError(fiber.StatusBadRequest, "resource_path_invalid", "路径首尾不能有空白，也不能包含控制字符或无法识别的字符。")
}

// 清理末尾的分隔符或点后，路径末尾可能再次出现空白。
func validSelectionPathText(value string) bool {
	return fsutil.ValidResourcePathText(value) && fsutil.ValidResourcePathText(filepath.Clean(value))
}

func canonicalSelectionPath(value, missingMessage string) (string, error) {
	if !validSelectionPathText(value) {
		return "", invalidResourcePathTextError()
	}
	canonical, err := fsutil.Canonical(value)
	if err != nil {
		return "", friendlyPathError(err, missingMessage)
	}
	if !fsutil.ValidResourcePathText(canonical) {
		return "", invalidResourcePathTextError()
	}
	return canonical, nil
}

func resourceFromRequest(in resourceRequest) (config.Dir, error) {
	if !validSelectionPathText(in.Path) {
		return config.Dir{}, invalidResourcePathTextError()
	}
	resource := config.Dir{
		ID:            strings.TrimSpace(in.ID),
		Name:          strings.TrimSpace(in.Name),
		Type:          strings.ToLower(strings.TrimSpace(in.Type)),
		Path:          in.Path,
		AllowDownload: in.AllowDownload,
		AllowUpload:   in.AllowUpload,
	}
	if resource.Type == "" || resource.Type == "dir" || resource.Type == "folder" {
		resource.Type = config.ResourceDirectory
	}
	if resource.Type == config.ResourceFile {
		resource.AllowUpload = false
	}
	if resource.Name == "" {
		resource.Name = resource.ID
	}
	if resource.ID == "" || resource.Path == "" {
		return resource, fiber.NewError(fiber.StatusBadRequest, "请填写共享标识和路径。")
	}
	if !validAPIResourceID(resource.ID) {
		return resource, fiber.NewError(fiber.StatusBadRequest, "共享标识只能包含英文字母、数字、短横线和下划线。")
	}
	if resource.Type != config.ResourceDirectory && resource.Type != config.ResourceFile {
		return resource, fiber.NewError(fiber.StatusBadRequest, "资源类型只能是目录或单文件。")
	}
	return resource, nil
}

func validAPIResourceID(id string) bool {
	for _, r := range id {
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_' {
			continue
		}
		return false
	}
	return id != ""
}

func validateResourcePath(resource config.Dir) error {
	return validateResourcePathWithHook(resource, nil)
}

func validateResourcePathWithHook(resource config.Dir, beforeOpen func()) error {
	info, err := os.Stat(resource.Path)
	if err != nil {
		return friendlyPathError(err, "路径不存在，请先确认服务端路径。")
	}
	if resource.Type == config.ResourceFile {
		if !info.Mode().IsRegular() {
			return resourceFileNotRegularError()
		}
		if beforeOpen != nil {
			beforeOpen()
		}
		file, err := openDownloadFile(resource.Path)
		if err != nil {
			return resourceFileChangedError()
		}
		opened, statErr := file.Stat()
		closeErr := file.Close()
		if statErr != nil || closeErr != nil {
			return resourceFileChangedError()
		}
		if !opened.Mode().IsRegular() {
			return resourceFileNotRegularError()
		}
		if !os.SameFile(info, opened) || info.Size() != opened.Size() || !info.ModTime().Equal(opened.ModTime()) {
			return resourceFileChangedError()
		}
		return nil
	}
	if !info.IsDir() {
		return fiber.NewError(fiber.StatusBadRequest, "目录资源必须指向目录，不能指向文件。")
	}
	if resource.AllowDownload {
		dir, err := os.Open(resource.Path)
		if err != nil {
			return friendlyPathError(err, "目录不可读取，请检查服务端权限。")
		}
		_ = dir.Close()
	}
	if resource.AllowUpload {
		test, err := os.CreateTemp(resource.Path, ".write-test-*.tmp")
		if err != nil {
			return friendlyPathError(err, "目录不可写入，请检查服务端权限。")
		}
		name := test.Name()
		_ = test.Close()
		_ = os.Remove(name)
	}
	return nil
}

func resourceFileNotRegularError() error {
	return newCodedAPIError(fiber.StatusBadRequest, "resource_file_not_regular", "单文件资源目标不可用。")
}

func resourceFileChangedError() error {
	return newCodedAPIError(fiber.StatusConflict, "resource_file_changed", "单文件资源在校验期间发生变化，请重试。")
}

func (s *Server) validateResourceSelection(cfg *config.Config, resource config.Dir) error {
	if err := s.validateProtectedResourcePath(cfg, resource); err != nil {
		return err
	}
	if cfg.FilePicker.Mode == "restricted" && !resourceWithinPickerRoots(cfg.FilePicker.Roots, resource) {
		return newCodedAPIError(fiber.StatusForbidden, "resource_path_outside_allowlist", "资源路径不在服务端允许范围内。")
	}
	return nil
}

func resourceWithinPickerRoots(roots []config.FilePickerRoot, resource config.Dir) bool {
	for _, root := range roots {
		if resource.Type == config.ResourceFile && !root.AllowSelectFiles || resource.Type == config.ResourceDirectory && !root.AllowSelectDirs {
			continue
		}
		inside, err := fsutil.IsInside(root.Path, resource.Path)
		if err == nil && inside {
			return true
		}
	}
	return false
}

func (s *Server) resourceRequiresLegacyRestrictions(cfg *config.Config, resource config.Dir) bool {
	return cfg.FilePicker.Mode == "restricted" && !resourceWithinPickerRoots(cfg.FilePicker.Roots, resource)
}

func validateLegacyResourceUpdate(current, next config.Dir) error {
	widened := current.AccountAccess != nil && (next.AccountAccess == nil || len(addedMembers(current.AccountAccess, next.AccountAccess)) != 0)
	if widened || current.Path != next.Path || current.Type != next.Type || next.AllowDownload && !current.AllowDownload || next.AllowUpload && !current.AllowUpload {
		return newCodedAPIError(fiber.StatusForbidden, "resource_path_outside_allowlist", "旧资源只能删除、修改显示名称或收紧权限。")
	}
	return nil
}

type protectedResourcePaths struct {
	files       []string
	directories []string
	staticDir   string
	configDir   string
	err         error
}

func (s *Server) protectedResourcePaths(cfg *config.Config) protectedResourcePaths {
	paths := protectedResourcePaths{}
	appendFile := func(path string) {
		if strings.TrimSpace(path) != "" {
			paths.files = append(paths.files, path)
		}
	}
	appendFile(s.configPath)
	if s.configPath != "" {
		appendFile(s.configPath + ".bak")
		paths.configDir = filepath.Dir(s.configPath)
		appendFile(s.configPath + ".pre-migration.bak")
		appendFile(filepath.Join(paths.configDir, "settings.yaml"))
		appendFile(filepath.Join(paths.configDir, "settings.yaml.bak"))
	}
	appendFile(cfg.Database.Path)
	if cfg.Database.Path != "" {
		appendFile(cfg.Database.Path + "-wal")
		appendFile(cfg.Database.Path + "-shm")
		appendFile(cfg.Database.Path + "-journal")
		if canonicalDB, err := fsutil.Canonical(cfg.Database.Path); err == nil {
			appendFile(canonicalDB + "-wal")
			appendFile(canonicalDB + "-shm")
			appendFile(canonicalDB + "-journal")
		}
	}
	if executable, err := os.Executable(); err == nil {
		appendFile(executable)
	} else {
		paths.err = err
	}
	if strings.TrimSpace(cfg.Web.StaticDir) != "" {
		paths.staticDir = cfg.Web.StaticDir
		paths.directories = append(paths.directories, cfg.Web.StaticDir)
	}
	return paths
}

func (s *Server) validateProtectedResourcePath(cfg *config.Config, resource config.Dir) error {
	if err := s.validateHostProtectedPath(resource); err != nil {
		return err
	}
	protected := s.protectedResourcePaths(cfg)
	reject := func() error {
		return newCodedAPIError(fiber.StatusForbidden, "resource_path_protected", "该路径受服务端保护，不能配置为资源。")
	}
	if protected.err != nil {
		return reject()
	}
	if resource.Type == config.ResourceFile {
		if protected.configDir != "" {
			sameDir, err := fsutil.SamePath(filepath.Dir(resource.Path), protected.configDir)
			if err != nil {
				return reject()
			}
			matched, matchErr := filepath.Match(".config-*.yaml.tmp", strings.ToLower(filepath.Base(resource.Path)))
			if matchErr != nil || sameDir && matched {
				return reject()
			}
		}
		for _, protectedFile := range protected.files {
			equal, err := canonicalPathsEqual(resource.Path, protectedFile)
			if err != nil || equal {
				return reject()
			}
		}
		for _, protectedDir := range protected.directories {
			inside, err := fsutil.IsInside(protectedDir, resource.Path)
			if err != nil || inside {
				return reject()
			}
		}
		return nil
	}
	for _, protectedFile := range protected.files {
		contains, err := fsutil.IsInside(resource.Path, protectedFile)
		if err != nil || contains {
			return reject()
		}
	}
	for _, protectedDir := range protected.directories {
		contains, err := fsutil.IsInside(resource.Path, protectedDir)
		if err != nil || contains {
			return reject()
		}
		inside, err := fsutil.IsInside(protectedDir, resource.Path)
		if err != nil || inside {
			return reject()
		}
	}
	if resource.AllowUpload && protected.staticDir != "" {
		left, leftErr := fsutil.IsInside(resource.Path, protected.staticDir)
		right, rightErr := fsutil.IsInside(protected.staticDir, resource.Path)
		if leftErr != nil || rightErr != nil || left || right {
			return reject()
		}
	}
	return nil
}

func canonicalPathsEqual(left, right string) (bool, error) {
	return fsutil.SamePath(left, right)
}

func (s *Server) warnLegacyResourcesOutsideAllowlist() {
	if s.cfg().FilePicker.Mode != "restricted" {
		return
	}
	legacyIDs := make([]string, 0)
	cfg := s.cfg()
	for _, resource := range cfg.Resources() {
		if !resourceWithinPickerRoots(cfg.FilePicker.Roots, resource) {
			legacyIDs = append(legacyIDs, resource.ID)
		}
	}
	if len(legacyIDs) > 0 {
		sort.Strings(legacyIDs)
		log.Printf("level=WARN event=legacy_resources_outside_allowlist resource_ids=%q", strings.Join(legacyIDs, ","))
	}
}

func resourceAuthorizationFingerprint(dir config.Dir) string {
	return fingerprintAtPath(dir, canonicalResourcePath(dir.Path))
}

func fingerprintAtPath(dir config.Dir, canonical string) string {
	material := strings.Join([]string{
		"v1",
		dir.ID,
		dir.Type,
		canonical,
		strconv.FormatBool(dir.AllowUpload),
		strconv.FormatBool(dir.AllowDownload),
	}, "\x00")
	// Preserve v1 exactly for old resources and their outstanding links.
	if a := dir.AccountAccess; a != nil {
		material += "\x00account-access\x00" + a.Mode + "\x00" + strings.Join(a.Members, "\x00")
	}
	sum := sha256.Sum256([]byte(material))
	return hex.EncodeToString(sum[:])
}

// A queue may survive navigation, but cannot silently follow a changed root.
// Keep path-derived fingerprints private and invalidate stale selections on restart.
var resourceVersionKey = sync.OnceValue(func() []byte {
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		panic(err)
	}
	return key
})

func resourceVersion(fingerprint string) string {
	mac := hmac.New(sha256.New, resourceVersionKey())
	mac.Write([]byte(fingerprint))
	return hex.EncodeToString(mac.Sum(nil))
}

// The host saves a canonical selection, not a link to follow. Check the
// original spelling before resolving any child against a possibly new root.
// Standalone configuration files may deliberately use aliases or lazy roots.
func (s *Server) resourceRootCurrent(dir config.Dir) bool {
	if s.hostPrivateDir == "" {
		return true
	}
	real, err := filepath.EvalSymlinks(dir.Path)
	if err != nil || real != dir.Path {
		return false
	}
	info, err := os.Lstat(real)
	return err == nil && (dir.Type == config.ResourceDirectory && info.IsDir() || dir.Type == config.ResourceFile && info.Mode().IsRegular())
}

// Hosted roots are already canonical. Never recompute a binding from a new
// symlink target, or fall back to the saved string when the root is missing.
func (s *Server) checkedResourceFingerprint(dir config.Dir) string {
	if s.hostPrivateDir == "" {
		return resourceAuthorizationFingerprint(dir)
	}
	if !s.resourceRootCurrent(dir) {
		return ""
	}
	return fingerprintAtPath(dir, dir.Path)
}

func (s *Server) matchesResourceBinding(stored string, dir config.Dir) bool {
	return stored != "" && stored == s.checkedResourceFingerprint(dir)
}

func canonicalResourcePath(path string) string {
	cleaned := filepath.Clean(strings.TrimSpace(path))
	abs, err := filepath.Abs(cleaned)
	if err != nil {
		return cleaned
	}
	if real, err := filepath.EvalSymlinks(abs); err == nil {
		return filepath.Clean(real)
	}
	return filepath.Clean(abs)
}

func resourceTypeLabel(value string) string {
	if value == config.ResourceFile {
		return "单文件"
	}
	return "目录"
}

func (s *Server) dirFromQuery(c *fiber.Ctx) (config.Dir, error) {
	return s.accessibleDir(c, c.Query("dirId"))
}

func (s *Server) accessibleDir(c *fiber.Ctx, dirID string) (config.Dir, error) {
	dir, ok := s.cfg().Dir(dirID)
	if !ok || !s.canAccessResource(c, dir) {
		return config.Dir{}, fiber.ErrNotFound
	}
	if !s.resourceRootCurrent(dir) {
		return config.Dir{}, fiber.ErrForbidden
	}
	return dir, nil
}
