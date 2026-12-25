package server

import (
	"database/sql"
	"errors"
)

// InterruptHostUploads fences even fully buffered uploads before the host
// interrupts sockets. A commit already inside the gate keeps its real result.
func (r *Runtime) InterruptHostUploads() error {
	r.BeginDrain()
	r.activeMu.Lock()
	defer r.activeMu.Unlock()
	// An upgrade can race the last cleanup. Never touch the store if shutdown
	// has already passed the active-request barrier.
	if r.active == 0 {
		return nil
	}
	s := r.server
	s.transferGateMu.Lock()
	defer s.transferGateMu.Unlock()
	r.forceStop = true
	var leases []int64
	s.transfers.mu.RLock()
	for _, p := range s.transfers.permits {
		if p.leaseID != 0 && !p.published && !p.canceling {
			leases = append(leases, p.leaseID)
		}
	}
	s.transfers.mu.RUnlock()
	var result error
	for _, id := range leases {
		if err := s.store.CancelUploadOperation(id); err == nil {
			s.transfers.cancelUploadLease(id)
		} else if !errors.Is(err, sql.ErrNoRows) {
			result = errors.Join(result, err)
		}
	}
	return result
}
