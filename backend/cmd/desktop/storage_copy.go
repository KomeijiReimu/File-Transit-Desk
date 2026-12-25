package main

import (
	"database/sql"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"runtime"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/fsutil"
	"filetrans-backend/internal/instance"
)

// Called with the instance lock held, before host.New can open a database.
// Write the new origin last so a crash between YAML updates can be retried.
func prepareStorage(root string) error {
	if _, err := storagePath(root); err != nil {
		return err
	}
	path := filepath.Join(root, "private", storageOrigin)
	origin, _, err := readLocation(path)
	if os.IsNotExist(err) || err == nil && origin.Path == root {
		return nil
	}
	if err != nil || !filepath.IsAbs(origin.Path) {
		return errors.New("无法确认原数据位置，请检查数据目录。")
	}
	paths, err := config.PlanDesktopPaths(root, origin.Path, root)
	if err != nil {
		return err
	}
	if err := paths.Write(root); err != nil {
		return err
	}
	origin.Path = root
	return writeLocation(path, origin)
}

func copyStorage(source, target string) error {
	source, err := storagePath(source)
	if err != nil || !hasStorage(source) {
		return errors.New("未找到可复制的数据，请检查原数据目录。")
	}
	if inside, err := fsutil.IsInside(source, target); err != nil || inside {
		return errors.New("请选择原数据目录以外的空目录。")
	}
	old := filepath.Join(source, "private")
	if info, err := os.Lstat(old); err != nil || !info.IsDir() {
		return errors.New("原数据目录中缺少应用配置目录。")
	}
	lock, err := instance.Acquire(filepath.Join(old, "server.db"))
	if err != nil {
		return errors.New("无法使用原数据目录。请检查写入权限，并关闭其他正在运行的文件传输台。")
	}
	defer lock.Close()
	if _, err := storagePath(source); err != nil {
		return err
	}
	origin, _, err := readLocation(filepath.Join(old, storageOrigin))
	if !os.IsNotExist(err) && (err != nil || origin.Path != source) {
		return errors.New("请先在原位置打开应用，确认数据位置后再复制。")
	}
	paths, err := config.PlanDesktopPaths(source, source, target)
	if err != nil {
		return err
	}
	// Reserve a brand new private directory rather than merging with one that
	// appeared since selection. Never replace or unlink an instance lock.
	private := filepath.Join(target, "private")
	if err := os.MkdirAll(target, 0700); err != nil {
		return err
	}
	if err := os.Mkdir(private, 0700); err != nil {
		return fmt.Errorf("无法创建新的数据目录，请选择可写入的空目录：%w", err)
	}
	to, err := instance.Acquire(filepath.Join(private, "server.db"))
	if err != nil {
		return errors.New("无法使用新数据目录。请检查写入权限，并关闭其他正在运行的文件传输台。")
	}
	defer to.Close()
	for dir, only := range map[string]string{target: "private", private: "server.db.lock"} {
		entries, err := os.ReadDir(dir)
		if err != nil || len(entries) != 1 || entries[0].Name() != only {
			return errors.New("新数据目录已被使用，请重新选择空目录。")
		}
	}
	// The destination is not usable until the fence disappears. Leave it in
	// place on failure, including process death, rather than recursively
	// deleting a user-selected directory or publishing a partial profile.
	pending := filepath.Join(private, storagePending)
	if err := os.WriteFile(pending, []byte("1"), 0600); err != nil {
		return err
	}
	// Whitelist managed data only. Never migrate the browser runtime/cache,
	// lock files, reopen messages, rollback backups or SQLite sidecars.
	for _, name := range []string{"inbox", "desk-inbox", "server-inbox", "outbox", "private/config.yaml", "private/settings.yaml.bak"} {
		path := filepath.Join(source, name)
		if _, err := os.Lstat(path); os.IsNotExist(err) {
			continue
		}
		if err := copyTree(path, filepath.Join(target, name)); err != nil {
			return fmt.Errorf("复制 %s 失败，原数据仍保留：%w", name, err)
		}
	}
	if db := filepath.Join(old, "server.db"); paths.HasService() {
		if err := snapshotDatabase(db, filepath.Join(private, "server.db")); err != nil {
			return fmt.Errorf("复制或校验数据库失败，原数据仍保留：%w", err)
		}
	}
	if err := paths.Write(target); err != nil {
		return err
	}
	return os.Remove(pending)
}

func copyTree(source, target string) error {
	return filepath.WalkDir(source, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(source, path)
		if err != nil || !filepath.IsLocal(rel) {
			return errors.New("文件路径无效。")
		}
		dst := filepath.Join(target, rel)
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if info.IsDir() {
			return os.Mkdir(dst, 0700)
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("请先移出符号链接或特殊文件：%s", rel)
		}
		if fsutil.IsUploadTempName(entry.Name()) {
			return nil
		}
		in, err := os.Open(path)
		if err != nil {
			return err
		}
		defer in.Close()
		if fi, err := in.Stat(); err != nil || !os.SameFile(fi, info) {
			return errors.New("复制期间文件已改变。")
		}
		out, err := os.OpenFile(dst, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return err
		}
		n, err := io.Copy(out, in)
		if err = errors.Join(err, out.Sync(), out.Close()); err != nil {
			return err
		}
		if fi, err := in.Stat(); err != nil || n != info.Size() || fi.Size() != n || !fi.ModTime().Equal(info.ModTime()) {
			return errors.New("复制期间文件已改变。")
		}
		return os.Chtimes(dst, info.ModTime(), info.ModTime())
	})
}

// VACUUM INTO takes a consistent SQLite snapshot, including committed WAL
// pages. Do not open the original through store.Open: it runs migrations.
func snapshotDatabase(source, target string) error {
	path := filepath.ToSlash(source)
	if runtime.GOOS == "windows" {
		path = "/" + path
	}
	uri := url.URL{Scheme: "file", Path: path, RawQuery: "mode=ro&_busy_timeout=5000"}
	db, err := sql.Open("sqlite3", uri.String())
	if err != nil {
		return err
	}
	defer db.Close()
	f, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := db.Exec("VACUUM INTO ?", target); err != nil {
		return err
	}
	if err := f.Sync(); err != nil {
		return err
	}
	check, err := sql.Open("sqlite3", target)
	if err != nil {
		return err
	}
	defer check.Close()
	var result string
	if err := check.QueryRow("PRAGMA integrity_check").Scan(&result); err != nil || result != "ok" {
		return errors.New("数据库完整性检查未通过。")
	}
	return nil
}
