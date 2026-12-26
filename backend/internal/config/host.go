package config

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"

	"filetrans-backend/internal/security"
	"gopkg.in/yaml.v3"
)

// SaveHostConfig creates the two layers without copying an example. Subsequent
// edits use the same settings merge as the web administrator.
func SaveHostConfig(path string, c *Config, credentialsChanged bool) error {
	if c.Legacy() || c.Auth.Admin.PasswordSHA256 != "" {
		return ErrLegacyConfig
	}
	next, err := c.NormalizedClone()
	if err != nil {
		return err
	}
	if next.source == nil {
		node, err := configNode(next)
		if err != nil {
			return err
		}
		data, err := yaml.Marshal(node)
		if err != nil {
			return err
		}
		if err := writeFileAtomic(filepath.Join(filepath.Dir(path), "settings.yaml"), data, 0600); err != nil {
			return err
		}
	} else if err := SaveAtomic(path, next); err != nil {
		return err
	} else if !credentialsChanged {
		return nil
	}
	data, err := yaml.Marshal(map[string]any{"admin": map[string]string{
		"username": next.Auth.Admin.Username, "password_hash": next.Auth.Admin.PasswordHash,
	}})
	if err != nil {
		return err
	}
	return writeFileAtomic(path, data, 0600)
}

// SaveHostProfile updates the original token-only profile. Its resources are
// deliberately separate from the ones an anonymous visitor can browse.
func SaveHostProfile(path string, mode, host string, port int, resources []Dir) error {
	p, err := LoadHostProfile(path)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	p.SelectLegacy(mode, host, port, resources)
	return p.Save(path)
}

// SelectLegacy must not reactivate a dormant visitor policy just because a
// token-only client selected quick sharing after an account service was used.
func (p *HostProfile) SelectLegacy(mode, host string, port int, resources []Dir) {
	p.TokenOnly = mode == "quick" && p.Visitor != nil && (p.Mode == "server" || p.TokenOnly)
	p.Mode, p.Host, p.Port, p.Resources = mode, host, port, CloneDirs(resources)
}

func (p *HostProfile) normalizeAccountAccess() error {
	// The active account resources are stored in settings.yaml; host.yaml only
	// carries account restrictions for the paused service list.
	public := [][]Dir{p.Resources}
	if p.Visitor != nil {
		public = append(public, p.Visitor.Resources, p.Visitor.Paused)
	}
	for _, dirs := range public {
		for _, d := range dirs {
			if d.AccountAccess != nil {
				return ErrInvalidConfig
			}
		}
	}
	p.ServicePaused = CloneDirs(p.ServicePaused)
	for i := range p.ServicePaused {
		access, err := NormalizeAccountAccess(p.ServicePaused[i].AccountAccess)
		if err != nil {
			return err
		}
		p.ServicePaused[i].AccountAccess = access
	}
	return nil
}

func (p HostProfile) Save(path string) error {
	if p.Mode != "quick" && p.Mode != "server" {
		return errors.New("请选择访问方式。")
	}
	if len(p.ServicePaused) != 0 && !validHostResources(p.ServicePaused) {
		return ErrInvalidConfig
	}
	if err := p.normalizeAccountAccess(); err != nil {
		return err
	}
	var doc yaml.Node
	if err := doc.Encode(p); err != nil {
		return err
	}
	mergePausedItems(nodeField(&doc, "service_paused"), p.pausedItems)
	data, err := yaml.Marshal(&doc)
	if err != nil {
		return err
	}
	return writeFileAtomic(path, data, 0600)
}

type HostProfile struct {
	Mode            string
	Host            string
	Port            int
	Resources       []Dir
	TokenOnly       bool         `yaml:"token_only,omitempty"`
	ServiceAutoHost bool         `yaml:"service_auto_host,omitempty"`
	ServicePaused   []Dir        `yaml:"service_paused,omitempty"`
	RemoteAdmin     *bool        `yaml:"remote_admin,omitempty"`
	AdminLocalOnly  bool         `yaml:"admin_local_only,omitempty"`
	Visitor         *HostVisitor `yaml:"visitor,omitempty"`

	pausedItems map[string]*yaml.Node
}

type HostVisitor struct {
	Version         int
	Access          string
	PasswordHash    string `yaml:"password_hash,omitempty"`
	Chat            bool   `yaml:"chat,omitempty"`
	AutoHost        bool   `yaml:"auto_host"`
	Host            string
	Port            int
	UploadMaxMB     int `yaml:"upload_max_mb"`
	UploadMaxFileMB int `yaml:"upload_max_file_mb"`
	Resources       []Dir
	Paused          []Dir `yaml:"paused,omitempty"`
}

const HostVisitorVersion = 1

func ValidateHostLimits(total, file int) error {
	maxMB := maxUploadLimitMB
	if strconv.IntSize == 32 {
		maxMB = 2047
	}
	if total < 1 || total > maxMB {
		return fmt.Errorf("每次上传的总量上限须在 1 至 %d MB 之间。", maxMB)
	}
	if file < 1 || file > total {
		return errors.New("单个文件的上限至少为 1 MB，且不能超过每次上传的总量上限。")
	}
	return nil
}

func validHostAddress(host string, port int) bool {
	ip, err := netip.ParseAddr(host)
	return err == nil && ip.Zone() == "" && !ip.Is4In6() && (ip.IsLoopback() || ip.IsGlobalUnicast() || host == "0.0.0.0") && port >= 1 && port <= 65535
}

// Check the file's structure without opening a deactivated profile's paths.
// Disconnected disks are not corruption, and are checked again on activation.
func validHostResources(resources []Dir) bool {
	seen := make(map[string]bool, len(resources))
	for _, d := range resources {
		if !validResourceID(d.ID) || seen[d.ID] || !filepath.IsAbs(d.Path) || !d.AllowDownload && !d.AllowUpload {
			return false
		}
		if d.Type != ResourceDirectory && (d.Type != ResourceFile || d.AllowUpload) {
			return false
		}
		seen[d.ID] = true
	}
	return resources != nil
}

func restorePaused(paused []Dir) bool {
	if len(paused) != 0 && !validHostResources(paused) {
		return false
	}
	for i := range paused {
		paused[i].Disabled = true
	}
	return true
}

// A missing visitor block is legacy, not consent to publish the token profile.
// A present but unreadable policy must never be interpreted as open access.
func (v HostVisitor) valid() bool {
	if v.Version != HostVisitorVersion || !validHostAddress(v.Host, v.Port) || !validHostResources(v.Resources) || ValidateHostLimits(v.UploadMaxMB, v.UploadMaxFileMB) != nil {
		return false
	}
	return v.Access == "open" && v.PasswordHash == "" || v.Access == "password" && security.Validate(v.PasswordHash) == nil
}

func LoadHostProfile(path string) (HostProfile, error) {
	var p HostProfile
	fi, err := os.Lstat(path)
	if err != nil {
		return p, err
	}
	if !fi.Mode().IsRegular() {
		return p, ErrInvalidConfig
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return p, err
	}
	var doc yaml.Node
	d := yaml.NewDecoder(bytes.NewReader(data))
	if d.Decode(&doc) != nil || d.Decode(new(any)) != io.EOF || len(doc.Content) != 1 || doc.Content[0].Kind != yaml.MappingNode {
		return HostProfile{}, ErrInvalidConfig
	}
	// Only paused account resources can carry settings.yaml extensions. Keep
	// strict field checks everywhere else, including the visitor policy.
	if seq := nodeField(&doc, "service_paused"); seq != nil {
		var rows []Dir
		if hasYAMLReference(seq) || seq.Decode(&rows) != nil || checkResourceAccessNodes(seq, true) != nil {
			return HostProfile{}, ErrInvalidConfig
		}
		p.pausedItems = resourceItems(seq)
		if seq.Encode(rows) != nil {
			return HostProfile{}, ErrInvalidConfig
		}
		data, err = yaml.Marshal(&doc)
		if err != nil {
			return HostProfile{}, ErrInvalidConfig
		}
	}
	d = yaml.NewDecoder(bytes.NewReader(data))
	d.KnownFields(true)
	if d.Decode(&p) != nil || (p.Mode != "quick" && p.Mode != "server") || !validHostAddress(p.Host, p.Port) || !validHostResources(p.Resources) {
		return HostProfile{}, ErrInvalidConfig
	}
	// A generated bootstrap credential must never inherit legacy remote access.
	if p.AdminLocalOnly && (p.RemoteAdmin == nil || *p.RemoteAdmin) {
		return HostProfile{}, ErrInvalidConfig
	}
	if p.Visitor != nil {
		if !p.Visitor.valid() || !restorePaused(p.Visitor.Paused) {
			return HostProfile{}, ErrInvalidConfig
		}
	}
	// Null decodes to nil just like an absent block. Only truly absent
	// fields get the pre-policy defaults.
	if p.Visitor == nil && nodeField(&doc, "visitor") != nil || p.RemoteAdmin == nil && nodeField(&doc, "remote_admin") != nil {
		return HostProfile{}, ErrInvalidConfig
	}
	visitor := nodeField(&doc, "visitor")
	if checkResourceAccessNodes(nodeField(&doc, "resources"), false) != nil ||
		checkResourceAccessNodes(nodeField(visitor, "resources"), false) != nil || checkResourceAccessNodes(nodeField(visitor, "paused"), false) != nil || p.normalizeAccountAccess() != nil {
		return HostProfile{}, ErrInvalidConfig
	}
	if !restorePaused(p.ServicePaused) {
		return HostProfile{}, ErrInvalidConfig
	}
	return p, nil
}

const hostMarker = ".host-pending.json"
const hostBackup = ".host-rollback"

var hostFiles = [...]string{"config.yaml", "settings.yaml", "settings.yaml.bak", "host.yaml"}

// HostJournal stores only file identities. Hashes remain in the private copies
// of the bootstrap and visitor profiles, never in the marker or settings.yaml.
type HostJournal struct {
	ID       string
	HadDB    bool
	Previous map[string]string // empty digest means the file did not exist
}

func PendingHostSave(dir string) (*HostJournal, error) {
	data, err := os.ReadFile(filepath.Join(dir, hostMarker))
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var j HostJournal
	if json.Unmarshal(data, &j) != nil || j.ID == "" || len(j.Previous) != len(hostFiles) {
		return nil, errors.New("本机保存记录损坏。")
	}
	for _, name := range hostFiles {
		if _, ok := j.Previous[name]; !ok {
			return nil, errors.New("本机保存记录不完整。")
		}
	}
	return &j, nil
}

func BeginHostSave(dir, id string) (*HostJournal, error) {
	if _, err := os.Lstat(filepath.Join(dir, hostMarker)); !os.IsNotExist(err) {
		return nil, errors.New("请重启应用以恢复上次保存。")
	}
	backup := filepath.Join(dir, hostBackup)
	if err := os.Mkdir(backup, 0700); err != nil && !os.IsExist(err) {
		return nil, err
	}
	if fi, err := os.Lstat(backup); err != nil || !fi.IsDir() {
		return nil, errors.New("临时备份目录不可用。")
	}
	j := &HostJournal{ID: id, Previous: map[string]string{}}
	if fi, err := os.Lstat(filepath.Join(dir, "server.db")); err == nil && fi.Mode().IsRegular() {
		j.HadDB = true
	} else if !os.IsNotExist(err) {
		return nil, errors.New("账号数据库不可用。")
	}
	if !j.HadDB {
		for _, suffix := range []string{"-journal", "-shm", "-wal"} {
			if _, err := os.Lstat(filepath.Join(dir, "server.db"+suffix)); !os.IsNotExist(err) {
				return nil, errors.New("检测到未恢复的数据库日志。")
			}
		}
	}
	for _, name := range hostFiles {
		path := filepath.Join(dir, name)
		fi, err := os.Lstat(path)
		if os.IsNotExist(err) {
			j.Previous[name] = ""
			continue
		}
		if err != nil || !fi.Mode().IsRegular() {
			return nil, fmt.Errorf("无法备份 %s。", name)
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return nil, err
		}
		if err := writeFileAtomic(filepath.Join(backup, name), data, 0600); err != nil {
			return nil, err
		}
		j.Previous[name] = fmt.Sprintf("%x", sha256.Sum256(data))
	}
	data, err := json.Marshal(j)
	if err != nil {
		return nil, err
	}
	if err := writeFileAtomic(filepath.Join(dir, hostMarker), data, 0600); err != nil {
		return nil, err
	}
	return j, nil
}

// Restore is repeatable: keep every backup and the marker until all restored
// files (including an originally absent first-run DB) are durable.
func (j *HostJournal) Restore(dir string) error {
	for _, name := range hostFiles {
		path := filepath.Join(dir, name)
		if j.Previous[name] == "" {
			if err := removeHostFile(path); err != nil {
				return err
			}
			continue
		}
		data, err := os.ReadFile(filepath.Join(dir, hostBackup, name))
		if err != nil || fmt.Sprintf("%x", sha256.Sum256(data)) != j.Previous[name] {
			return fmt.Errorf("无法恢复 %s。", name)
		}
		if err := writeFileAtomic(path, data, 0600); err != nil {
			return err
		}
	}
	if !j.HadDB {
		for _, suffix := range []string{"-journal", "-shm", "-wal", ""} {
			if err := removeHostFile(filepath.Join(dir, "server.db"+suffix)); err != nil {
				return err
			}
		}
	}
	return syncDir(dir)
}

func removeHostFile(path string) error {
	fi, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil || !fi.Mode().IsRegular() {
		return fmt.Errorf("无法清理 %s。", filepath.Base(path))
	}
	return os.Remove(path)
}

func FinishHostSave(dir string) error {
	if err := removeHostFile(filepath.Join(dir, hostMarker)); err != nil {
		return err
	}
	if err := syncDir(dir); err != nil {
		return err
	}
	return DiscardHostBackups(dir)
}

func DiscardHostBackups(dir string) error {
	path := filepath.Join(dir, hostBackup)
	fi, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil || !fi.IsDir() {
		return errors.New("无法清理临时备份。")
	}
	for _, name := range hostFiles {
		if err := removeHostFile(filepath.Join(path, name)); err != nil {
			return err
		}
	}
	// A process can die between CreateTemp and Rename while staging a copy.
	// Only clean regular files in this dedicated directory, never recurse or
	// follow a symlink. Unknown entries are preserved and fail the final Rmdir.
	entries, err := os.ReadDir(path)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if matched, _ := filepath.Match(".config-?*.yaml.tmp", entry.Name()); matched {
			if err := removeHostFile(filepath.Join(path, entry.Name())); err != nil {
				return err
			}
		}
	}
	return os.Remove(path)
}
