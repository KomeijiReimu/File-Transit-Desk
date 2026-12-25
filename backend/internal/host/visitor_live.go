package host

import (
	"reflect"

	"filetrans-backend/internal/config"
)

// Called under c.mu after the normal revision, resource and path checks.
// Compare every non-resource setting, including write-only passwords. New
// policy fields must default to requiring a restart rather than being ignored.
func (c *Controller) applyVisitorResources(before, in Settings, next *config.Config, paused []config.Dir) (bool, error) {
	if !c.desk || c.mode != quick || in.Mode != quick || c.run == nil || c.run.stopping {
		return false, nil
	}
	before.Resources, in.Resources = nil, nil
	before.Revision, in.Revision = "", ""
	if !reflect.DeepEqual(before, in) {
		return false, nil
	}
	handled, err := c.run.runtime.ApplyVisitorResources(next.Resources(), func() error {
		return c.saveQuick(in, next, paused)
	})
	if err != nil && c.profileErr != nil {
		// A sync failure may follow a successful rename. Block further starts
		// and drain the old instance instead of serving an uncertain policy.
		c.stopLocked(c.run)
		return true, c.profileErr
	}
	return handled, err
}
