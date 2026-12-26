package host

import (
	"net"
	"sync"
	"time"

	"github.com/valyala/fasthttp"
)

// Keep the original TCP connections (and their file transfer fast paths).
// fasthttp considers even a partial header active, so its idle list alone
// cannot tell us which sockets are blocking shutdown.
type connections struct {
	mu      sync.Mutex
	open    map[net.Conn]struct{}
	closing bool
	wg      sync.WaitGroup
}

func (cs *connections) track(conn net.Conn, state fasthttp.ConnState) {
	switch state {
	case fasthttp.StateNew:
		cs.mu.Lock()
		if cs.closing {
			cs.mu.Unlock()
			_ = conn.Close()
			return
		}
		if cs.open == nil {
			cs.open = make(map[net.Conn]struct{})
		}
		cs.open[conn] = struct{}{}
		cs.wg.Add(1)
		cs.mu.Unlock()
	case fasthttp.StateClosed, fasthttp.StateHijacked:
		cs.mu.Lock()
		if _, ok := cs.open[conn]; ok {
			delete(cs.open, conn)
			cs.wg.Done()
		}
		cs.mu.Unlock()
	}
}

func (cs *connections) snapshotAndSeal() []net.Conn {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	cs.closing = true
	conns := make([]net.Conn, 0, len(cs.open))
	for conn := range cs.open {
		conns = append(conns, conn)
	}
	return conns
}

func (cs *connections) drain() {
	cs.stopReads()
	cs.wg.Wait()
}

func (cs *connections) stopReads() {
	// Only after admission cleanup. Stop new reads first, then wake any
	// pending receive: Windows CloseRead alone does not cancel a WSARecv
	// posted when fasthttp resets its keepalive deadline between these calls.
	// Leave writes alone for pipelined responses and draining 503s.
	for _, conn := range cs.snapshotAndSeal() {
		if tcp, ok := conn.(interface{ CloseRead() error }); ok {
			_ = tcp.CloseRead()
		}
		_ = conn.SetReadDeadline(time.Now())
	}
}

// StopNow starts or escalates the same shutdown as Stop. The request and
// maintenance cleanup barriers still own completion and the store lifetime.
func (c *Controller) StopNow() error {
	c.mu.Lock()
	r := c.run
	if r != nil {
		r.interrupting = true
		c.stopLocked(r)
	}
	c.mu.Unlock()
	if r == nil {
		return nil
	}
	err := r.runtime.InterruptHostUploads()
	for _, conn := range r.listener.snapshotAndSeal() {
		_ = conn.Close()
	}
	return err
}
