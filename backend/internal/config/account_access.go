package config

import (
	"errors"
	"slices"
	"strings"

	"gopkg.in/yaml.v3"
)

// AccountAccess is only meaningful for account-service resources. Absence is
// the legacy policy; a present but invalid policy must never become absence.
type AccountAccess struct {
	Mode    string   `json:"mode" yaml:"mode"`
	Members []string `json:"members,omitempty" yaml:"members,omitempty"`
}

func NormalizeAccountAccess(a *AccountAccess) (*AccountAccess, error) {
	if a == nil {
		return nil, nil
	}
	if a.Mode != "selected" || len(a.Members) == 0 {
		return nil, errors.New("指定账号访问时，请至少选择一个个人账号。")
	}
	for _, key := range a.Members {
		if len(key) != 32 || strings.Trim(key, "0123456789abcdef") != "" {
			return nil, errors.New("账号标识无效，请重新选择账号。")
		}
	}
	members := slices.Clone(a.Members)
	slices.Sort(members)
	return &AccountAccess{Mode: a.Mode, Members: slices.Compact(members)}, nil
}

func SameAccountAccess(a, b *AccountAccess) bool {
	if a == nil || b == nil {
		return a == b
	}
	if a.Mode != b.Mode {
		return false
	}
	if slices.Equal(a.Members, b.Members) {
		return true
	}
	left, err := NormalizeAccountAccess(a)
	if err != nil {
		return false
	}
	right, err := NormalizeAccountAccess(b)
	return err == nil && slices.Equal(left.Members, right.Members)
}

func SameDir(a, b Dir) bool {
	left, right := a.AccountAccess, b.AccountAccess
	a.AccountAccess, b.AccountAccess = nil, nil
	return a == b && SameAccountAccess(left, right)
}

func CloneDir(d Dir) Dir {
	if d.AccountAccess != nil {
		access := *d.AccountAccess
		access.Members = slices.Clone(access.Members)
		d.AccountAccess = &access
	}
	return d
}

func CloneDirs(dirs []Dir) []Dir {
	out := slices.Clone(dirs)
	for i := range out {
		out[i] = CloneDir(out[i])
	}
	return out
}

// yaml.v3 decodes an explicit null pointer just like a missing key. Check the
// document before that distinction is lost, including paused service entries.
func checkResourceAccessNodes(seq *yaml.Node, service bool) error {
	if seq == nil {
		return nil
	}
	for _, item := range seq.Content {
		if a := nodeField(item, "account_access"); a != nil && (!service || a.Kind != yaml.MappingNode) {
			return errors.New("账号访问范围只能用于账号服务，且不能为空。")
		}
	}
	return nil
}

// The general YAML merge only iterates keys present in the new document.
// Handle omitempty removal explicitly, even when a resource moves lists. Keep
// unknown resource and policy fields while canonicalizing the member sequence.
func syncResourceAccess(doc *yaml.Node, c *Config) error {
	storage := nodeField(doc, "storage")
	byID := make(map[string]*AccountAccess, len(c.Storage.Dirs)+len(c.Storage.Shares))
	for _, group := range [][]Dir{c.Storage.Dirs, c.Storage.Shares} {
		for _, d := range group {
			byID[d.ID] = d.AccountAccess
		}
	}
	for _, field := range []string{"dirs", "shares"} {
		seq := nodeField(storage, field)
		if seq == nil {
			continue
		}
		for _, item := range seq.Content {
			id := nodeField(item, "id")
			if id == nil {
				continue
			}
			policy, ok := byID[strings.TrimSpace(id.Value)]
			if !ok {
				continue
			}
			if policy == nil {
				removeNodeField(item, "account_access")
				continue
			}
			access := nodeField(item, "account_access")
			members := nodeField(access, "members")
			if members == nil {
				return errors.New("无法保存账号访问范围，请检查资源配置。")
			}
			var current []string
			if err := members.Decode(&current); err != nil {
				return err
			}
			if !slices.Equal(current, policy.Members) {
				if err := members.Encode(policy.Members); err != nil {
					return err
				}
			}
		}
	}
	return nil
}
