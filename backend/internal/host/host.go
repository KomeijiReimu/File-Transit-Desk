// Package host owns the local settings and the lifetime of one transfer server.
// It has no GUI dependencies and never starts a listener on construction.
package host

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/fsutil"
	"filetrans-backend/internal/server"
	"filetrans-backend/internal/store"
)

type State struct {
	Settings        Settings `json:"settings"`
	Running         bool     `json:"running"`
	Stopping        bool     `json:"stopping"`
	Addresses       []string `json:"addresses"`
	Interfaces      []string `json:"interfaces"`
	Inbox           string   `json:"inbox"`
	Error           string   `json:"error,omitempty"`
	Active          int      `json:"active"`
	AdminConfigured bool     `json:"adminConfigured"`
	GuestEnabled    bool     `json:"guestEnabled"`
}

type Controller struct {
	mu         sync.Mutex
	private    string
	mode       string
	profiles   map[string]*config.Config
	guest      bool
	closed     bool
	lastErr    error
	profileErr error
	serviceErr error
	run        *instance
}

type instance struct {
	runtime  *server.Runtime
	store    *store.Store
	listener net.Listener
	stopping bool
	served   chan error
	done     chan struct{}
	err      error
}

func New(dataDir string) (*Controller, error) {
	if dataDir == "" || !fsutil.ValidResourcePathText(dataDir) || strings.Contains(dataDir, "?") {
		return nil, errors.New("请选择有效的应用数据目录。")
	}
	root, err := filepath.Abs(dataDir)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(root, 0700); err != nil {
		return nil, err
	}
	root, err = filepath.EvalSymlinks(root)
	if err != nil {
		return nil, err
	}
	if !fsutil.ValidResourcePathText(root) {
		return nil, errors.New("请选择有效的应用数据目录。")
	}
	c := &Controller{private: filepath.Join(root, "private")}
	for _, dir := range []string{c.private, c.inbox(quick), c.inbox(service)} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			return nil, err
		}
		if real, err := filepath.EvalSymlinks(dir); err != nil || real != dir {
			return nil, fmt.Errorf("应用目录不能指向其他位置：%s", dir)
		}
	}
	c.loadProfiles()
	return c, nil
}

func (c *Controller) State() State {
	interfaces := localIPs()
	c.mu.Lock()
	defer c.mu.Unlock()
	s := State{Settings: c.profile(c.mode), Interfaces: interfaces, Addresses: []string{}, Inbox: c.inbox(c.mode),
		AdminConfigured: c.profiles[service].Auth.Admin.PasswordHash != "", GuestEnabled: c.guest}
	if err := errors.Join(c.lastErr, c.profileErr, c.serviceErr); err != nil {
		s.Error = err.Error()
	}
	if r := c.run; r != nil {
		s.Running, s.Stopping = !r.stopping, r.stopping
		s.Active = r.runtime.HostActive()
		if s.Running {
			s.Addresses = origins(s.Settings, interfaces)
			if c.mode == service {
				if enabled, err := r.store.HostGuestEnabled(); err == nil {
					s.GuestEnabled = enabled
				}
			}
		}
	}
	return s
}

func localIPs() []string {
	ips := []string{"127.0.0.1"}
	addrs, _ := net.InterfaceAddrs()
	for _, addr := range addrs {
		prefix, err := netip.ParsePrefix(addr.String())
		if err != nil {
			continue
		}
		ip := prefix.Addr().Unmap()
		if (ip.IsGlobalUnicast() || ip.IsLoopback()) && !slices.Contains(ips, ip.String()) {
			ips = append(ips, ip.String())
		}
	}
	slices.Sort(ips[1:])
	return ips
}

func listenEndpoint(host string, port int) (server.ListenEndpoint, error) {
	ep, err := server.ResolveListenEndpoint(host, port)
	if err != nil {
		return ep, errors.New("请选择本机 IP，端口范围为 1 至 65535。")
	}
	if ep.Host == "0.0.0.0" || slices.Contains(localIPs(), ep.Host) {
		return ep, nil
	}
	// Android may conceal the interface list. An explicit, unicast device IP
	// supplied by the native client must still pass the real bind in Start.
	if ip, err := netip.ParseAddr(ep.Host); runtime.GOOS == "android" && err == nil && ip.IsGlobalUnicast() && ip.Zone() == "" {
		return ep, nil
	}
	return ep, errors.New("请选择本机 IP 或 0.0.0.0。")
}

func origins(s Settings, interfaces []string) []string {
	port := strconv.Itoa(s.Port)
	if s.Host != "0.0.0.0" {
		return []string{"http://" + net.JoinHostPort(s.Host, port)}
	}
	out := []string{}
	for _, host := range interfaces {
		if ip, err := netip.ParseAddr(host); err == nil && ip.Is4() && !ip.IsUnspecified() {
			out = append(out, "http://"+net.JoinHostPort(host, port))
		}
	}
	return out
}

// Waiting for the first Accept prevents a concurrent Stop from shutting down
// Fiber before it has registered the pre-bound socket.
type readyListener struct {
	net.Listener
	once  sync.Once
	ready chan struct{}
}

func (l *readyListener) Accept() (net.Conn, error) {
	l.once.Do(func() { close(l.ready) })
	return l.Listener.Accept()
}

func (c *Controller) Start() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.startLocked(c.mode)
}

// StartService selects the long-running profile for this process only. The
// desktop's last saved mode and quick-share resources stay untouched.
func (c *Controller) StartService() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.startLocked(service)
}

func (c *Controller) startLocked(mode string) (err error) {
	defer func() { c.lastErr = err }()
	if c.closed || c.run != nil {
		return errors.New("无法重复启动，请等待服务停止。")
	}
	if mode == service {
		if err := errors.Join(c.profileErr, c.serviceErr); err != nil {
			return err
		}
	}
	cfg := c.profiles[mode]
	ep, err := listenEndpoint(cfg.Server.Host, cfg.Server.Port)
	if err != nil {
		return err
	}
	if err := server.ValidateHostResources(cfg, c.bootstrap()); err != nil {
		return err
	}
	options := server.Options{DevFrontendPort: 5173, HostPrivateDir: c.private}
	db := cfg.Database.Path
	if mode == quick {
		options.FrontGuard = server.QuickGuard
		db = ":memory:"
	} else if cfg.Auth.Admin.PasswordHash == "" {
		return errors.New("请先设置管理员密码。")
	}
	listener, err := net.Listen(ep.Network, ep.Address())
	if err != nil {
		return fmt.Errorf("无法监听 %s：%w", ep.Address(), err)
	}
	st, err := store.Open(db, cfg.Audit.Retain)
	if err != nil {
		_ = listener.Close()
		return err
	}
	rt, err := server.NewRuntimeWithOptions(cfg, st, c.bootstrap(), options)
	if err != nil {
		_ = listener.Close()
		_ = st.DB.Close()
		return err
	}
	l := &readyListener{Listener: listener, ready: make(chan struct{})}
	r := &instance{runtime: rt, store: st, listener: l, served: make(chan error, 1), done: make(chan struct{})}
	go func() {
		r.served <- rt.App.Listener(l)
		c.mu.Lock()
		defer c.mu.Unlock()
		if c.run == r && !r.stopping {
			c.stopLocked(r)
		}
	}()
	select {
	case <-l.ready:
		c.mode = mode
		c.run = r
		return nil
	case serveErr := <-r.served:
		_ = listener.Close()
		_ = rt.Shutdown()
		return fmt.Errorf("服务未能启动：%v", serveErr)
	}
}

func (c *Controller) Link(id, kind string) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	// The mobile host only exposes its fixed inbox and immutable import IDs.
	target, ok := c.profiles[quick].Dir(id)
	if !ok {
		return "", errors.New("请选择要共享的内容。")
	}
	return c.linkLocked(target, kind)
}

// LinkSelected preserves the desktop's selected resource across concurrent
// control requests. A stale view cannot grant access to a replacement.
func (c *Controller) LinkSelected(expected config.Dir, kind string) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.linkLocked(expected, kind)
}

func (c *Controller) linkLocked(expected config.Dir, kind string) (string, error) {
	if c.run == nil || c.run.stopping {
		return "", errors.New("请先启动服务。")
	}
	if c.mode != quick {
		return "", errors.New("请在快速共享中生成链接。")
	}
	return c.run.runtime.HostLink(expected, kind)
}

func (c *Controller) Transfers() []server.HostTransfer {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.run == nil {
		return []server.HostTransfer{}
	}
	return c.run.runtime.HostTransfers()
}

func (c *Controller) Cancel(id string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.run == nil || !c.run.runtime.HostCancel(id) {
		return errors.New("这项传输已结束或不支持取消。")
	}
	return nil
}

func (c *Controller) Stop() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.run != nil {
		c.stopLocked(c.run)
	}
	return nil
}

func (c *Controller) stopLocked(r *instance) {
	if r.stopping {
		return
	}
	r.stopping = true
	r.runtime.BeginDrain()
	go func() {
		err := r.runtime.Shutdown()
		_ = r.listener.Close()
		if serveErr := <-r.served; serveErr != nil && !errors.Is(serveErr, net.ErrClosed) {
			err = errors.Join(err, serveErr)
		}
		c.mu.Lock()
		defer c.mu.Unlock()
		if c.mode == service {
			c.refreshService()
		}
		c.run, c.lastErr, r.err = nil, err, err
		close(r.done)
	}()
}

func (c *Controller) Close() error {
	c.mu.Lock()
	c.closed = true
	r := c.run
	if r != nil {
		c.stopLocked(r)
	}
	c.mu.Unlock()
	if r == nil {
		return nil
	}
	<-r.done
	return r.err
}
