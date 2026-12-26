package main

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"

	"filetrans-backend/internal/fsutil"
	"filetrans-backend/internal/instance"
)

type storagePlan struct {
	Root     string `json:"root"`
	Portable string `json:"portable"`
	System   string `json:"system"`
	Existing bool   `json:"existing"`
	Problem  string `json:"problem,omitempty"`

	marker, fallback string
	previous         string
	explicit, silent bool
}

// An ID binds the launcher preference to the data, not just to a drive letter.
// The private copy records the last absolute location for portable moves.
type storageLocation struct {
	Path string `json:"path"`
	ID   string `json:"id"`
}

const (
	storageMarker  = ".file-transit-desk.json"
	storageOrigin  = ".storage.json"
	storagePending = ".copy-in-progress"
)

func discoverStorage(explicit string, interactive bool) (storagePlan, error) {
	if explicit != "" {
		root, err := filepath.Abs(explicit)
		if err != nil {
			return storagePlan{}, err
		}
		root, err = storagePath(root)
		return storagePlan{Root: root, explicit: true}, err
	}
	exe, err := os.Executable()
	if err != nil {
		return storagePlan{}, err
	}
	exe, err = filepath.EvalSymlinks(exe)
	if err != nil {
		return storagePlan{}, err
	}
	base, _ := os.UserConfigDir()
	return storageAt(filepath.Dir(exe), base, interactive)
}

func storageAt(dir, base string, interactive bool) (storagePlan, error) {
	return storageForPlatform(dir, base, interactive, runtime.GOOS)
}

func storageForPlatform(dir, base string, interactive bool, platform string) (storagePlan, error) {
	// Never write into a signed application bundle, even on a writable disk.
	if platform == "darwin" && filepath.Base(dir) == "MacOS" && filepath.Base(filepath.Dir(dir)) == "Contents" {
		bundle := filepath.Dir(filepath.Dir(dir))
		if strings.EqualFold(filepath.Ext(bundle), ".app") {
			dir = strings.TrimSuffix(bundle, filepath.Ext(bundle)) + " Data"
		}
	}
	p := storagePlan{Portable: filepath.Join(dir, "data"), marker: filepath.Join(dir, storageMarker), silent: !interactive}
	if filepath.IsAbs(base) {
		base = storageSystemAlias(filepath.Clean(base), platform)
		p.System = filepath.Join(base, "FileTransitDesk")
		key := sha256.Sum256([]byte(dir))
		p.fallback = filepath.Join(base, fmt.Sprintf(".file-transit-desk-%x.json", key[:12]))
		if _, err := storagePath(p.System); err != nil {
			p.Existing = true // inaccessible data must not look like a fresh install
		} else {
			entries, err := os.ReadDir(p.System)
			p.Existing = len(entries) != 0 || err != nil && !os.IsNotExist(err)
		}
	}
	problem := func(err error) (storagePlan, error) {
		if !interactive {
			return p, err
		}
		p.Problem = err.Error()
		return p, nil
	}
	// A read-only installation may have a per-user override for this exact
	// installation. A broken preference is never treated as a first launch.
	for _, path := range []string{p.fallback, p.marker} {
		if path == "" {
			continue
		}
		loc, raw, err := readLocation(path)
		if os.IsNotExist(err) {
			continue
		}
		p.marker, p.previous = path, raw
		if err != nil {
			return problem(errors.New("无法读取上次选择的数据位置，请重新选择原数据目录。"))
		}
		if loc.Path == "data" {
			loc.Path = p.Portable
		}
		root, err := storagePath(loc.Path)
		if err != nil {
			return problem(err)
		}
		origin, _, err := readLocation(filepath.Join(root, "private", storageOrigin))
		if err != nil || origin.ID != loc.ID || !filepath.IsAbs(origin.Path) {
			return problem(fmt.Errorf("找不到上次使用的数据，请检查驱动器或重新选择目录：%s", root))
		}
		p.Root = root
		return p, nil
	}
	if !interactive {
		if platform == "windows" {
			portable, err := storagePath(p.Portable)
			if err != nil {
				return p, err
			}
			entries, err := os.ReadDir(portable)
			if err != nil && !os.IsNotExist(err) {
				return p, err
			}
			if len(entries) != 0 && !hasStorage(portable) {
				return p, errors.New("程序旁的 data 目录已有其他文件，请用 -data 指定数据目录。")
			}
			if !p.Existing || len(entries) != 0 && (hasProfile(portable) || !hasProfile(p.System)) {
				p.Root = portable
				return p, nil
			}
		}
		if p.System == "" {
			return p, errors.New("找不到系统用户目录，请用 -data 指定数据目录。")
		}
		root, err := storagePath(p.System)
		if err == nil && p.Existing && !hasStorage(root) {
			return p, errors.New("系统目录中已有文件，但找不到原数据。请用 -data 指定数据目录。")
		}
		p.Root = root
		return p, err
	}
	return p, nil
}

// macOS exposes its system temporary folders through these OS-owned aliases.
// Normalize only that leading component. Further symlinks remain forbidden.
func storageSystemAlias(path, platform string) string {
	if platform == "darwin" {
		for _, prefix := range []string{"/var", "/tmp"} {
			if path == prefix || strings.HasPrefix(path, prefix+"/") {
				return "/private" + path
			}
		}
	}
	return path
}

func (p storagePlan) selectRoot(path string, migrate bool) (string, error) {
	root, err := storagePath(path)
	if err != nil {
		return "", err
	}
	source := p.Root
	if source == "" {
		source = p.System
	}
	entries, err := os.ReadDir(root)
	if err != nil && !os.IsNotExist(err) {
		return "", fmt.Errorf("无法打开数据目录，请检查访问权限：%w", err)
	}
	needsData := p.Existing || p.Root != "" || p.Problem != ""
	if migrate {
		if len(entries) != 0 {
			return "", errors.New("这个文件夹不为空，请选择空文件夹迁移数据。")
		}
		if err := copyStorage(source, root); err != nil {
			return "", err
		}
	} else if len(entries) != 0 {
		if !hasStorage(root) {
			if needsData {
				return "", errors.New("这里已有其他文件，未找到原数据。请选择原数据目录。")
			}
			return "", errors.New("这里已有其他文件，请选择空目录或原数据目录。")
		}
	} else if needsData {
		return "", errors.New("这里没有原数据。请选择原数据目录，或将原数据复制到这里。")
	}
	if err := os.MkdirAll(filepath.Join(root, "private"), 0700); err != nil {
		return "", fmt.Errorf("无法创建数据目录，请选择可写入的位置：%w", err)
	}
	return storagePath(root)
}

func hasStorage(root string) bool {
	if info, err := os.Lstat(filepath.Join(root, "private")); err != nil || !info.IsDir() {
		return false
	}
	for _, name := range []string{"inbox", "desk-inbox", "server-inbox", "outbox"} {
		if _, err := os.Lstat(filepath.Join(root, name)); err == nil {
			return true
		}
	}
	return hasProfile(root)
}

func hasProfile(root string) bool {
	for _, name := range []string{"private/host.yaml", "private/config.yaml", "private/settings.yaml", "private/server.db", "private/" + storageOrigin} {
		if _, err := os.Lstat(filepath.Join(root, name)); err == nil {
			return true
		}
	}
	return false
}

// Validate before instance.Acquire: it follows an existing database or lock
// symlink, and host.New may open SQLite sidecars or recover a journal.
func storagePath(path string) (string, error) {
	if !filepath.IsAbs(path) || !fsutil.ValidResourcePathText(path) || strings.Contains(path, "?") {
		return "", errors.New("请输入本机数据目录的完整路径。")
	}
	root := storageSystemAlias(filepath.Clean(path), runtime.GOOS)
	if runtime.GOOS == "windows" {
		if len(filepath.VolumeName(root)) != 2 || len(root) < 4 || !filepath.IsLocal(root[3:]) {
			return "", errors.New("请选择本机驱动器上的数据目录。")
		}
		for _, part := range strings.Split(root[3:], `\`) {
			if strings.TrimRight(part, ". ") != part {
				return "", errors.New("目录名不能以空格或句点结尾。")
			}
		}
	}
	real, err := fsutil.Canonical(root)
	if err != nil || root == filepath.Dir(root) || real != root && !(runtime.GOOS == "windows" && strings.EqualFold(root, real)) {
		return "", errors.New("请选择可访问的本机目录，不能使用符号链接。")
	}
	private := filepath.Join(real, "private")
	for _, dir := range []string{real, private, filepath.Join(real, "inbox"), filepath.Join(real, "desk-inbox"), filepath.Join(real, "server-inbox"), filepath.Join(real, "outbox"), filepath.Join(private, ".host-rollback")} {
		if fi, err := os.Lstat(dir); !os.IsNotExist(err) && (err != nil || !fi.IsDir()) {
			return "", fmt.Errorf("目录不可用或指向其他位置：%s", dir)
		}
	}
	for _, name := range []string{"config.yaml", "settings.yaml", "settings.yaml.bak", "host.yaml", "server.db", "server.db.lock", "server.db-wal", "server.db-shm", "server.db-journal", storageOrigin, ".host-pending.json"} {
		if fi, err := os.Lstat(filepath.Join(private, name)); !os.IsNotExist(err) && (err != nil || !fi.Mode().IsRegular()) {
			return "", fmt.Errorf("无法安全打开 %s，请检查文件和访问权限。", name)
		}
	}
	if _, err := os.Lstat(filepath.Join(private, storagePending)); !os.IsNotExist(err) {
		return "", errors.New("上次复制尚未完成，请使用原目录或重新复制到空目录。")
	}
	return real, nil
}

func readLocation(path string) (storageLocation, string, error) {
	var loc storageLocation
	fi, err := os.Lstat(path)
	if err != nil {
		return loc, "", err
	}
	if !fi.Mode().IsRegular() || fi.Size() > 256<<10 {
		return loc, "", errors.New("数据位置记录无效。")
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return loc, "", err
	}
	if json.Unmarshal(b, &loc) != nil || len(loc.ID) != 32 || !fsutil.ValidResourcePathText(loc.Path) {
		return loc, string(b), errors.New("数据位置记录已损坏。")
	}
	return loc, string(b), nil
}

func writeLocation(path string, loc storageLocation) error {
	b, err := json.Marshal(loc)
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".storage-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(b); err == nil {
		err = f.Sync()
	}
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}

func (p *storagePlan) remember(root string) error {
	if p.explicit || p.silent && root == p.Root || p.marker == "" {
		return nil
	}
	path := filepath.Join(root, "private", storageOrigin)
	loc, _, err := readLocation(path)
	if os.IsNotExist(err) {
		var id [16]byte
		if _, err := rand.Read(id[:]); err != nil {
			return err
		}
		loc = storageLocation{Path: root, ID: fmt.Sprintf("%x", id)}
		if err := writeLocation(path, loc); err != nil {
			return err
		}
	} else if err != nil || loc.Path != root {
		return errors.New("数据位置已更改，请重新启动应用。")
	}
	if rel, err := filepath.Rel(p.Portable, root); err == nil && rel == "." {
		loc.Path = "data"
	}
	if prior, raw, err := readLocation(p.marker); err == nil && raw == p.previous && prior == loc {
		return nil
	}
	for _, path := range []string{p.marker, p.marker + ".lock"} {
		if fi, err := os.Lstat(path); err == nil && !fi.Mode().IsRegular() {
			return errors.New("无法安全保存数据位置。")
		}
	}
	lock, err := instance.Acquire(p.marker)
	if err != nil {
		return p.rememberUser(root, err)
	}
	defer lock.Close()
	_, raw, err := readLocation(p.marker)
	if raw != p.previous || err != nil && !os.IsNotExist(err) && raw == "" {
		return errors.New("数据位置已更改或无法读取，请重新启动应用。")
	}
	if loc.Path == "data" && p.marker == p.fallback {
		// Switching back from a per-user override must travel with the app.
		// Retire that override only after the relative preference is durable.
		portable := *p
		portable.marker = filepath.Join(filepath.Dir(p.Portable), storageMarker)
		_, portable.previous, _ = readLocation(portable.marker)
		if err := portable.remember(root); err != nil {
			return err
		}
		if err := os.Remove(p.marker); err != nil {
			return err
		}
		*p = portable
		return nil
	}
	if err := writeLocation(p.marker, loc); err != nil {
		return p.rememberUser(root, err)
	}
	b, _ := json.Marshal(loc)
	p.Root, p.previous = root, string(b)
	return nil
}

func (p *storagePlan) rememberUser(root string, cause error) error {
	if (errors.Is(cause, os.ErrPermission) || errors.Is(cause, syscall.EROFS)) && p.fallback != "" && p.marker != p.fallback && root != p.Portable {
		user := *p
		user.marker, user.previous = p.fallback, ""
		if err := user.remember(root); err != nil {
			return err
		}
		*p = user
		return nil
	}
	return fmt.Errorf("无法保存数据位置，请检查程序目录的写入权限或关闭其他实例：%w", cause)
}
