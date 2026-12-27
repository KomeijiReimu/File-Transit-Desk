package host

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/store"
)

// The host is stopped and the controller mutex held during the whole save.
// Sync undo copies before opening even a first-run DB. Publish and reread all
// files inside the DB transaction, then commit the change ID with the accounts.
func (c *Controller) commitService(next *config.Config, change store.HostChange) error {
	_, err := config.BeginHostSave(c.private, change.ID)
	if err == nil {
		err = c.publishService(next, change)
	}
	if err != nil {
		// Even a commit error may have an uncertain outcome. Consult the durable
		// decision rather than assuming the new credentials are inactive.
		committed, recoveryErr := c.recoverHostSave()
		if recoveryErr != nil {
			c.blockServiceRecovery(recoveryErr)
			return c.profileErr
		}
		if !committed {
			return err
		}
		if err := c.loadService(); err != nil {
			c.blockServiceRecovery(err)
			return c.profileErr
		}
	} else if err := config.FinishHostSave(c.private); err != nil {
		// Commit succeeded. Do not report a failed password change or permit
		// another save to reuse an unresolved journal.
		c.profileErr = errors.New("设置已保存，但临时备份未清理。请重启应用后再保存。")
	}
	c.mode = service
	return nil
}

func (c *Controller) publishService(next *config.Config, change store.HostChange) error {
	st, err := store.Open(next.Database.Path, next.Audit.Retain)
	if err != nil {
		return err
	}
	defer st.DB.Close()
	var loaded *config.Config
	guest, err := st.ApplyHostChange(change, func() error {
		if err := config.SaveHostConfig(c.bootstrap(), next, change.AdminChanged); err != nil {
			return err
		}
		p := c.disk
		p.Mode = service
		if err := p.Save(c.profilePath()); err != nil {
			return err
		}
		// Keep the new layered baseline for future web edits, without opening
		// another connection against an uncommitted database.
		cfg, err := config.Load(c.bootstrap())
		if err != nil {
			return err
		}
		if cfg.Legacy() || cfg.Database.Path != next.Database.Path || cfg.Auth.Admin != next.Auth.Admin ||
			cfg.Accounts != next.Accounts || cfg.Auth.TOTPSecret != next.Auth.TOTPSecret {
			return errors.New("账号设置写入后校验失败。")
		}
		loaded = cfg
		return nil
	})
	if err != nil {
		return err
	}
	c.profiles[service], c.guest = loaded, guest
	return nil
}

func (c *Controller) recoverHostSave() (bool, error) {
	j, err := config.PendingHostSave(c.private)
	if err != nil {
		return false, err
	}
	if j == nil {
		return false, config.DiscardHostBackups(c.private)
	}
	db := filepath.Join(c.private, "server.db")
	committed := false
	if fi, err := os.Lstat(db); err == nil && fi.Mode().IsRegular() {
		var checkErr error
		committed, checkErr = store.HostChangeCommitted(db, j.ID)
		if checkErr != nil {
			return false, checkErr
		}
	} else if j.HadDB || !os.IsNotExist(err) {
		return false, errors.New("无法确认数据库提交状态。")
	}
	if !committed {
		if err := j.Restore(c.private); err != nil {
			return false, err
		}
	}
	return committed, config.FinishHostSave(c.private)
}

func (c *Controller) blockServiceRecovery(err error) {
	c.mode = quick
	c.profileErr = fmt.Errorf("上次保存的账号设置尚未恢复，无法确认密码是否已更改。请检查 %s 并重启应用：%w", c.private, err)
}
