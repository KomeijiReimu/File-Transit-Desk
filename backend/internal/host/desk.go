package host

import (
	"errors"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/security"
)

func (c *Controller) autoHost(mode string) bool {
	if mode == service {
		return c.disk.ServiceAutoHost || c.desk && c.profiles[service].Auth.Admin.PasswordHash == ""
	}
	return c.desk && (c.disk.Visitor == nil || c.disk.Visitor.AutoHost)
}

// Pause and resume preserve the entire selection. Between those transitions
// the owner can correct the audience without publishing the paused resource.
func splitResources(current, requested []config.Dir) (active, paused []config.Dir, err error) {
	old := make(map[string]config.Dir, len(current))
	for _, d := range current {
		old[d.ID] = d
	}
	seen := make(map[string]bool, len(requested))
	for _, d := range requested {
		if d.ID != "" {
			if strings.TrimSpace(d.ID) != d.ID || seen[d.ID] {
				return nil, nil, errors.New("资源 ID 无效或重复。")
			}
			seen[d.ID] = true
		}
		previous, exists := old[d.ID]
		if previous.Disabled || d.Disabled {
			if previous.Disabled && d.Disabled {
				// resolveResourceAccess has already checked the revision and
				// retained omitted policies. Only the audience may differ.
				previous.AccountAccess = d.AccountAccess
			}
			previous.Disabled = d.Disabled
			if !exists || !config.SameDir(previous, d) {
				return nil, nil, errors.New("共享内容已更改，请重新选择后再暂停或恢复。")
			}
			if d.Disabled {
				paused = append(paused, d)
				continue
			}
			if real, err := filepath.EvalSymlinks(d.Path); err != nil || real != d.Path {
				return nil, nil, errors.New("共享路径已改变，请重新选择。")
			}
		}
		active = append(active, d)
	}
	return active, paused, nil
}

func (c *Controller) saveQuick(in Settings, next *config.Config, paused []config.Dir) error {
	p := c.disk
	if c.desk {
		p.Mode, p.TokenOnly = quick, false
		v := &config.HostVisitor{Version: config.HostVisitorVersion, Access: in.Access, AutoHost: in.AutoHost, Chat: in.VisitorChat,
			Host: next.Server.Host, Port: next.Server.Port, Resources: next.Resources(), Paused: paused,
			UploadMaxMB: in.UploadMaxMB, UploadMaxFileMB: in.UploadMaxFileMB}
		if in.Access == "password" {
			if in.AccessPassword == "" {
				v.PasswordHash = p.Visitor.PasswordHash
			} else {
				hash, err := security.Hash([]byte(in.AccessPassword))
				if err != nil {
					return err
				}
				v.PasswordHash = hash
			}
		}
		p.Visitor = v
	} else {
		p.SelectLegacy(quick, next.Server.Host, next.Server.Port, next.Resources())
	}
	if c.profileErr == nil {
		if err := p.Save(c.profilePath()); err != nil {
			// A directory sync error may occur after publication. Never start
			// with the old access policy when the on-disk outcome is uncertain.
			if c.desk {
				c.profileErr = errors.New("无法确认访问设置是否已保存。请检查数据目录并重启应用。")
			}
			return err
		}
		c.disk = p
	}
	c.mode, c.profiles[quick] = quick, next
	return nil
}

// stopForApply runs under c.mu except while waiting for the ordinary graceful
// shutdown. Do not force-cancel a request admitted just before drain began.
func (c *Controller) stopForApply(before Settings) error {
	r := c.run
	if r.runtime.HostActive() != 0 {
		return errors.New("还有文件正在传输。请等传输结束或取消传输后再保存。")
	}
	c.applying = true
	defer func() { c.applying = false }()
	c.stopLocked(r)
	c.mu.Unlock()
	select {
	case <-r.done:
		c.mu.Lock()
	case <-time.After(5 * time.Second):
		c.mu.Lock()
		return errors.New("服务仍在停止。请等服务停止后再保存。")
	}
	if err := errors.Join(r.err, c.profileErr, c.serviceErr); err != nil {
		return err
	}
	if c.closed {
		return errors.New("应用正在退出，未保存设置。")
	}
	if before.Mode == service {
		after := c.profile(service)
		if !slices.EqualFunc(before.Resources, after.Resources, config.SameDir) || before.UploadMaxMB != after.UploadMaxMB || before.UploadMaxFileMB != after.UploadMaxFileMB ||
			before.accountPolicy() != after.accountPolicy() || before.TOTPConfigured != after.TOTPConfigured {
			return errSettingsChanged
		}
	}
	return nil
}
