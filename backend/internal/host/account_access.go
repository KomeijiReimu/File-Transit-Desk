package host

import (
	"errors"
	"slices"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/server"
	"filetrans-backend/internal/store"
)

func hasAccountAccess(resources []config.Dir) bool {
	for _, d := range resources {
		if d.AccountAccess != nil {
			return true
		}
	}
	return false
}

// Resolve by ID before splitting active and paused entries. Missing or null
// fields from an older editor retain the selection. Only a current revision
// can change it, including removing a restricted entry and replacing its ID.
func resolveResourceAccess(target, in Settings) ([]config.Dir, []string, error) {
	if in.Mode != service {
		if hasAccountAccess(in.Resources) {
			return nil, nil, errors.New("请先切换到账号登录，再指定可访问的账号。")
		}
		return in.Resources, nil, nil
	}
	previous := make(map[string]*config.AccountAccess)
	for _, dir := range target.Resources {
		if dir.AccountAccess != nil {
			previous[dir.ID] = dir.AccountAccess
		}
	}
	requested := slices.Clone(in.Resources)
	var added []string
	// Batch the additions across the entire form. Validate them with one
	// pinned account store only after all revisions and paths are accepted.
	collect := func(keys []string) error {
		added = append(added, keys...)
		return nil
	}
	for i, dir := range requested {
		old := previous[dir.ID]
		delete(previous, dir.ID)
		access, err := server.ResolveAccountAccess(old, dir.AccountAccess, collect)
		if err != nil {
			return nil, nil, err
		}
		if in.Revision == "" && !config.SameAccountAccess(old, access) {
			return nil, nil, errSettingsChanged
		}
		requested[i].AccountAccess = access
	}
	if len(previous) != 0 && in.Revision == "" {
		return nil, nil, errSettingsChanged
	}
	return requested, added, nil
}

func (c *Controller) validateNewMembersLocked(keys []string) error {
	if len(keys) == 0 {
		return nil
	}
	return c.withDeskAccountsLocked(func(st *store.Store, _ string) error {
		if err := st.ValidateAccountKeys(keys); errors.Is(err, store.ErrAccountKeysUnavailable) {
			return errors.New("请先开启一次账号共享以升级账号库，再指定可访问的账号。")
		} else if err != nil {
			return errors.New("请重新选择已启用的个人账号。")
		}
		return nil
	})
}
