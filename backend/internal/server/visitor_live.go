package server

import (
	"errors"

	"filetrans-backend/internal/config"
)

// ApplyVisitorResources returns false when the host must restart instead.
// The visitor's runtime-only settings (including chat limits) are not part of
// the host profile. Copy the live configuration and replace only its resources.
func (r *Runtime) ApplyVisitorResources(resources []config.Dir, persist func() error) (bool, error) {
	s := r.server
	if s.visitor == nil {
		return false, nil
	}
	s.configWriteMu.Lock()
	defer s.configWriteMu.Unlock()
	old := s.cfg()
	next := old.Clone()
	next.SetResources(resources)
	if len(ChangedHostResourceIDs(old, next)) != 0 {
		return false, nil
	}
	if err := ValidateHostResources(next, s.configPath); err != nil {
		return true, err
	}
	s.transferGateMu.Lock()
	defer s.transferGateMu.Unlock()
	if !r.IsReady() {
		return true, errors.New("服务正在停止，请稍后再保存。")
	}
	if err := persist(); err != nil {
		return true, err
	}
	s.replaceConfig(next)
	return true, nil
}
