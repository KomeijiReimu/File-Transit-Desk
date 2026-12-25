package config

import (
	"errors"
	"os"
	"path/filepath"
	"strings"

	"filetrans-backend/internal/fsutil"
	"gopkg.in/yaml.v3"
)

// DesktopPaths contains just the two path-bearing documents. Never serialize
// the merged Config: that would put administrator credentials in settings.
type DesktopPaths struct {
	host, settings []byte
}

func (p DesktopPaths) HasService() bool { return p.settings != nil }

// PlanDesktopPaths validates both profiles before publishing either. For a
// portable move the documents are already at next, and can be partly rebased
// after a crash. Reapplying this operation must not change permissions or IDs.
func PlanDesktopPaths(root, previous, next string) (DesktopPaths, error) {
	var result DesktopPaths
	private := filepath.Join(root, "private")
	if journal, err := PendingHostSave(private); err != nil || journal != nil {
		return result, errors.New("上次保存尚未完成。请在原位置重新启动应用，恢复设置后再复制。")
	}
	hostPath := filepath.Join(private, "host.yaml")
	profile, err := LoadHostProfile(hostPath)
	if err == nil {
		host, err := readYAML(hostPath)
		if err != nil {
			return result, errors.New("无法读取 host.yaml，请检查原目录中的共享设置。")
		}
		result.host, err = relocateDocument(host, previous, next, root == next, false)
		if err != nil {
			return result, err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return result, errors.New("无法读取 host.yaml，请检查原目录中的共享设置。")
	}
	service := profile.Mode == "server"
	for _, name := range []string{"config.yaml", "settings.yaml", "settings.yaml.bak", "server.db", "server.db-wal", "server.db-shm", "server.db-journal"} {
		if _, err := os.Lstat(filepath.Join(private, name)); !os.IsNotExist(err) {
			service = true
		}
	}
	if !service {
		return result, nil
	}
	info, err := os.Lstat(filepath.Join(private, "server.db"))
	if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
		return result, errors.New("账号数据库缺失或为空，请检查原数据目录中的 server.db。")
	}
	cfg, err := Load(filepath.Join(private, "config.yaml"))
	if err != nil || cfg.Legacy() {
		return result, errors.New("无法读取账号登录设置，请检查 config.yaml 和 settings.yaml。")
	}
	result.settings, err = relocateDocument(cfg.source.document, previous, next, root == next, true)
	return result, err
}

func relocateDocument(doc *yaml.Node, previous, next string, moved, service bool) ([]byte, error) {
	// An anchor shared with an unrelated field or a YAML merge would make
	// changing just the selected paths ambiguous. Do not guess at intent.
	if hasYAMLReference(doc) {
		return nil, errors.New("配置使用了 YAML 引用，请将路径改为独立字段后再迁移。")
	}
	// Rebase each list in place. Paused entries must stay paused, and the
	// original token-only list must never become the visitor's list.
	visitor := nodeField(doc, "visitor")
	resources := []*yaml.Node{
		nodeField(doc, "resources"), nodeField(doc, "service_paused"),
		nodeField(visitor, "resources"), nodeField(visitor, "paused"),
	}
	if service {
		db := nodeField(nodeField(doc, "database"), "path")
		if db == nil || db.Kind != yaml.ScalarNode {
			return nil, errors.New("账号登录设置中缺少数据库路径，请检查 settings.yaml。")
		}
		path := filepath.Clean(db.Value)
		if path != "server.db" && path != filepath.Join(previous, "private", "server.db") && !(moved && path == filepath.Join(next, "private", "server.db")) {
			return nil, errors.New("数据库不在原数据目录中，无法自动迁移。")
		}
		db.SetString(filepath.Join(next, "private", "server.db"))
		storage := nodeField(doc, "storage")
		resources = []*yaml.Node{nodeField(storage, "dirs"), nodeField(storage, "shares"), nodeField(nodeField(doc, "file_picker"), "roots")}
	}
	for _, seq := range resources {
		if seq == nil {
			continue
		}
		for _, item := range seq.Content {
			path := nodeField(item, "path")
			if path == nil || path.Kind != yaml.ScalarNode || path.Value == "" || !fsutil.ValidResourcePathText(path.Value) || !service && !filepath.IsAbs(path.Value) {
				return nil, errors.New("共享路径无效，请检查原目录中的共享设置。")
			}
			absolute := path.Value
			if !filepath.IsAbs(absolute) {
				absolute = filepath.Join(previous, "private", absolute)
			}
			rebased, err := relocateResource(absolute, previous, next, moved)
			if err != nil {
				return nil, err
			}
			if rebased != path.Value {
				path.SetString(rebased)
			}
		}
	}
	b, err := yaml.Marshal(doc)
	if err != nil {
		return nil, errors.New("无法保存迁移后的共享设置。")
	}
	return b, nil
}

func hasYAMLReference(n *yaml.Node) bool {
	if n.Kind == yaml.AliasNode || n.ShortTag() == "!!merge" {
		return true
	}
	for _, child := range n.Content {
		if hasYAMLReference(child) {
			return true
		}
	}
	return false
}

func relocateResource(path, previous, next string, moved bool) (string, error) {
	for _, root := range []string{previous, next} {
		rel, err := filepath.Rel(root, path)
		if err != nil || !filepath.IsLocal(rel) {
			continue
		}
		first, _, _ := strings.Cut(rel, string(filepath.Separator))
		if (root == previous || moved) && (first == "inbox" || first == "desk-inbox" || first == "server-inbox" || first == "outbox") {
			return filepath.Join(next, rel), nil
		}
		return "", errors.New("共享位置与数据目录冲突，请检查共享列表或选择其他目录。")
	}
	// Never place the database or credential files inside an external share.
	for _, pair := range [][2]string{{path, next}, {next, path}, {path, previous}, {filepath.Join(previous, "private"), path}} {
		if inside, err := fsutil.IsInside(pair[0], pair[1]); err != nil || inside {
			return "", errors.New("无法确认数据目录与共享位置相互独立，请检查共享列表或选择其他目录。")
		}
	}
	return path, nil
}

func (p DesktopPaths) Write(root string) error {
	private := filepath.Join(root, "private")
	if p.host != nil {
		path := filepath.Join(private, "host.yaml")
		if err := writeFileAtomic(path, p.host, 0600); err != nil {
			return err
		}
		if _, err := LoadHostProfile(path); err != nil {
			return errors.New("迁移后的共享设置校验失败。")
		}
	}
	if p.settings != nil {
		if err := writeFileAtomic(filepath.Join(private, "settings.yaml"), p.settings, 0600); err != nil {
			return err
		}
		cfg, err := Load(filepath.Join(private, "config.yaml"))
		if err != nil || cfg.Legacy() || cfg.Database.Path != filepath.Join(private, "server.db") {
			return errors.New("迁移后的账号登录设置未通过校验。")
		}
	}
	return syncDir(private)
}
