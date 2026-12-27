package server

import (
	"context"
	"fmt"
	"log"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/fsutil"
	"filetrans-backend/internal/store"
	"filetrans-backend/web"

	"github.com/gofiber/fiber/v2"
	"github.com/gofiber/fiber/v2/middleware/cors"
)

type Server struct {
	disableRemoteAdmin bool

	visitor        *visitorAccess
	hostPrivateDir string
	hostPaused     []config.Dir
	runtime        *Runtime
	configMu       sync.RWMutex
	configWriteMu  sync.Mutex
	totpGeneration atomic.Uint64
	transferGateMu sync.RWMutex
	config         *config.Config
	configRevision uint64 // guarded by configMu; scoped to the current runtime
	configPath     string
	store          *store.Store
	loginLimiter   *loginLimiter
	transfers      *transferRegistry
	// beforeUploadTransferRegister is a narrow deterministic test seam immediately before gate admission.
	beforeUploadTransferRegister func()
	// beforeUploadFinalCommit is a narrow deterministic test seam after staging close and before the commit gate.
	beforeUploadFinalCommit func()
	// afterDownloadFileHash is a deterministic test seam before final path identity validation.
	afterDownloadFileHash func()
	// duringDownloadFileHash is a deterministic test seam after opening/stat and before hashing bytes.
	duringDownloadFileHash func()
	// beforeDownloadHashAcquire is a deterministic test seam immediately before non-waiting slot acquisition.
	beforeDownloadHashAcquire func()
	// beforeDownloadFinalValidation is a deterministic test seam before canonical path identity re-resolution.
	beforeDownloadFinalValidation func()
	// beforeResourceFileOpen is a deterministic test seam between initial stat and safe open.
	beforeResourceFileOpen     func()
	prepareConfig              func(string, *config.Config) (*config.PreparedSave, *config.Config, error)
	commitPreparedConfig       func(*config.PreparedSave) (bool, error)
	revokeResourceAccess       func([]string) error
	adminVerifySlots           chan struct{}
	verifyAdminPHC             func(string, []byte) (bool, error)
	proxyResolver              *proxyResolver
	listenEndpoint             ListenEndpoint
	devMode                    bool
	devFrontendPort            int
	limiterMu                  sync.Mutex
	rateLimiter                *windowLimiter
	auditLimiter               *windowLimiter
	chatLimiter                *windowLimiter
	chatNow                    func() time.Time
	lookupSession              func(string) (store.Session, error)
	availableDiskSpace         func(string) (uint64, uint64, error)
	openDirectory              func(string) (fsutil.DirectoryReader, error)
	downloadHashMu             sync.Mutex
	downloadHashSlots          chan struct{}
	previewSlots               chan struct{}
	previewDecodeMu            sync.Mutex
	downloadHashFlights        map[string]*downloadHashFlight
	uploadCleanupMu            sync.Mutex
	uploadCleanupRunning       bool
	uploadCleanupPendingRoots  map[string]config.Dir
	uploadCleanupPendingSource uploadTempCleanupSource
	uploadTempWalker           uploadTempWalkFunc
	uploadTempKey              []byte
	maintenanceNow             func() time.Time
	maintenanceContext         func() context.Context
	maintenanceWG              *sync.WaitGroup
}

type Options struct {
	Visitor *VisitorPolicy
	// DisableRemoteAdmin affects the account HTTP API, not local desk controls.
	DisableRemoteAdmin bool
	// Embedded hosts reserve stdout for the control handshake, not listener banners.
	DisableStartupMessage bool
	// Optional host policy runs before credentials are resolved or any API is dispatched.
	FrontGuard       fiber.Handler
	HostPrivateDir   string
	HostPaused       []config.Dir
	DevMode          bool
	DevFrontendPort  int
	uploadTempWalker uploadTempWalkFunc
	maintenanceNow   func() time.Time
	chatNow          func() time.Time
	runtime          *Runtime
}

type codedAPIError struct {
	status  int
	code    string
	message string
	fields  fiber.Map
}

func (e *codedAPIError) Error() string { return e.message }

func newCodedAPIError(status int, code, message string) error {
	return &codedAPIError{status: status, code: code, message: message}
}

func newCodedAPIErrorWithFields(status int, code, message string, fields fiber.Map) error {
	return &codedAPIError{status: status, code: code, message: message, fields: fields}
}

const (
	loginLimitWindow      = 3 * time.Minute
	loginBlockFor         = 90 * time.Second
	loginMaxFailures      = 10
	maxUploadNameAttempts = 10000
)

func New(cfg *config.Config, st *store.Store) *fiber.App {
	return NewWithConfigPath(cfg, st, "")
}

func NewWithConfigPath(cfg *config.Config, st *store.Store, configPath string) *fiber.App {
	app, err := NewWithOptions(cfg, st, configPath, Options{DevFrontendPort: 5173})
	if err != nil {
		panic(err)
	}
	return app
}

func NewWithOptions(cfg *config.Config, st *store.Store, configPath string, options Options) (*fiber.App, error) {
	if options.DevFrontendPort < 1 || options.DevFrontendPort > 65535 {
		return nil, fmt.Errorf("开发前端端口必须在 1 至 65535 之间")
	}
	if cfg.Accounts.TOTPEnabled && !options.DevMode && cfg.Auth.DevAllowFixedCode && cfg.Auth.TOTPSecret == "" {
		return nil, fmt.Errorf("空 TOTP 密钥配合 auth.dev_allow_fixed_code 使用时，必须显式启用开发模式")
	}
	if cfg.Server.KeepaliveIdleTimeoutSeconds < 1 || cfg.Server.KeepaliveIdleTimeoutSeconds > 86400 {
		return nil, fmt.Errorf("HTTP 长连接空闲超时必须在 1 至 86400 秒之间")
	}
	resolver, err := newProxyResolver(cfg.Server)
	if err != nil {
		return nil, err
	}
	listenEndpoint, err := ResolveListenEndpoint(cfg.Server.Host, cfg.Server.Port)
	if err != nil {
		return nil, err
	}
	visitor, err := newVisitorAccess(options.Visitor)
	if err != nil {
		return nil, err
	}
	if err := validateAccessOverlap(cfg.Resources()); err != nil {
		return nil, err
	}
	if err := ValidateHostPaused(cfg.Resources(), options.HostPaused); err != nil {
		return nil, err
	}
	if visitor != nil {
		if err := requireVisitorStore(st); err != nil {
			return nil, err
		}
		if visitor.chat {
			cfg = visitorChatConfig(cfg)
		}
	}
	bodyLimit, err := checkedFiberBodyLimit(cfg.Storage.UploadMaxMB, int64(^uint(0)>>1))
	if err != nil {
		return nil, err
	}
	if err := st.RecoverUploadOperations(); err != nil {
		return nil, fmt.Errorf("recover upload operations: %w", err)
	}
	if visitor == nil {
		if err := st.CheckTOTPBinding(cfg.Accounts.TOTPEnabled, cfg.Auth.TOTPSecret); err != nil {
			return nil, fmt.Errorf("check TOTP binding: %w", err)
		}
	}
	disableRemoteAdmin := visitor == nil && options.DisableRemoteAdmin
	if disableRemoteAdmin {
		if err := st.RevokeRemoteAdminAccess(); err != nil {
			return nil, fmt.Errorf("revoke remote administrator access: %w", err)
		}
	}
	runtime := options.runtime
	compatibilityRuntime := runtime == nil
	if compatibilityRuntime {
		runtime = newRuntime(st)
	}
	s := &Server{runtime: runtime, config: cfg, configPath: configPath, store: st, loginLimiter: newLoginLimiter(), rateLimiter: newWindowLimiter(), auditLimiter: newWindowLimiter(), chatLimiter: newWindowLimiterWithMaxEntries(4096), chatNow: options.chatNow, transfers: newTransferRegistry(), adminVerifySlots: newAdminVerifySlots(cfg.Abuse.Login.MaxConcurrentAdminVerifications), proxyResolver: resolver, listenEndpoint: listenEndpoint, devMode: options.DevMode, devFrontendPort: options.DevFrontendPort, downloadHashSlots: make(chan struct{}, cfg.Downloads.MaxConcurrentHashes), downloadHashFlights: make(map[string]*downloadHashFlight)}
	runtime.server = s
	s.disableRemoteAdmin = disableRemoteAdmin
	s.visitor = visitor
	s.hostPrivateDir = options.HostPrivateDir
	s.hostPaused = config.CloneDirs(options.HostPaused)
	s.uploadTempWalker = options.uploadTempWalker
	s.uploadTempKey, err = st.UploadTempKey()
	if err != nil {
		return nil, fmt.Errorf("initialize upload temporary file key: %w", err)
	}
	s.maintenanceNow = options.maintenanceNow
	st.SetAuditPolicy(cfg.Audit.Retain, cfg.Audit.PruneEveryWrites)
	if cfg.Auth.Admin.PasswordHash == "" && cfg.Auth.Admin.PasswordSHA256 != "" {
		log.Printf("level=WARN event=legacy_admin_password_sha256")
	}
	s.warnLegacyResourcesOutsideAllowlist()
	app := fiber.New(fiber.Config{
		BodyLimit:             bodyLimit,
		StreamRequestBody:     true,
		DisableStartupMessage: options.DisableStartupMessage,
		// Keep fixed-length multipart bodies available to the authorized streaming handler.
		DisablePreParseMultipartForm: true,
		ErrorHandler:                 jsonErrorHandler,
		IdleTimeout:                  time.Duration(cfg.Server.KeepaliveIdleTimeoutSeconds) * time.Second,
		Network:                      listenEndpoint.Network,
	})
	app.Use(capabilityResponseHeaders)
	app.Use(runtime.requestAdmission)
	if options.FrontGuard != nil {
		app.Use(options.FrontGuard)
	}
	if s.visitor != nil {
		app.Use(s.visitor.guard)
	} else {
		s.accountOriginPolicy(app)
	}
	s.routes(app)
	s.static(app)
	runtime.App = app
	if err := runtime.runStartupMaintenance(); err != nil {
		log.Printf("[CRITICAL] event=chat_retention_startup_failed")
		runtime.cancel()
		return nil, fmt.Errorf("startup chat retention cleanup: %w", err)
	}
	if compatibilityRuntime {
		s.maintenanceContext = func() context.Context { return runtime.ctx }
		s.maintenanceWG = &runtime.wg
		s.triggerCurrentUploadTempCleanup(uploadCleanupSourceStartup)
	} else {
		runtime.startMaintenance()
	}
	runtime.initialized.Store(true)
	if compatibilityRuntime {
		app.Hooks().OnShutdown(func() error {
			runtime.cancel()
			runtime.wg.Wait()
			return nil
		})
	}
	return app, nil
}

func (s *Server) accountOriginPolicy(app *fiber.App) {
	// 接口使用 Cookie 凭据，CORS 必须显式列出允许来源，不能依赖通配符；
	// 同时动态允许同一主机名的开发前端端口，保证一键启动默认直连后端可用。
	app.Use(cors.New(cors.Config{
		AllowOriginsFunc: func(origin string) bool {
			for _, allowed := range s.cfg().CORS.AllowOrigins {
				if strings.TrimSpace(allowed) == origin {
					return true
				}
			}
			return s.devMode && developmentFrontendOrigin(origin, s.devFrontendPort)
		},
		AllowHeaders:     "Origin, Content-Type, Accept, Authorization, X-Session-Binding",
		AllowMethods:     "GET,POST,PUT,DELETE,OPTIONS",
		AllowCredentials: true,
	}))
	app.Use(s.csrfOriginGuard)
}

func NewRuntimeWithOptions(cfg *config.Config, st *store.Store, configPath string, options Options) (*Runtime, error) {
	runtime := newRuntime(st)
	options.runtime = runtime
	if _, err := NewWithOptions(cfg, st, configPath, options); err != nil {
		runtime.cancel()
		return nil, err
	}
	return runtime, nil
}

func checkedFiberBodyLimit(uploadMB int, maxInt int64) (int, error) {
	const bytesPerMiB int64 = 1024 * 1024
	if uploadMB <= 0 || maxInt <= 0 || int64(uploadMB) > maxInt/bytesPerMiB {
		return 0, fmt.Errorf("storage.upload_max_mb is not representable on this platform")
	}
	return int(int64(uploadMB) * bytesPerMiB), nil
}

func capabilityResponseHeaders(c *fiber.Ctx) error {
	path := strings.ToLower(strings.TrimSuffix(c.Path(), "/"))
	sensitive := path == "/t" || strings.HasPrefix(path, "/t/") || strings.HasPrefix(path, "/share/")
	if path == "/api/tokens" {
		sensitive = true
	}
	if path == "/api/chat" || strings.HasPrefix(path, "/api/chat/") || path == "/api/admin/chat" || strings.HasPrefix(path, "/api/admin/chat/") {
		sensitive = true
	}
	if path == "/api/auth" || strings.HasPrefix(path, "/api/auth/") {
		sensitive = true
	}
	switch path {
	case "/api/files/preview", "/api/files/download-lease", "/api/files/download-by-lease", "/api/files/upload-lease", "/api/files/upload-raw-by-lease", "/api/files/upload-by-lease":
		sensitive = true
	}
	if sensitive {
		c.Set(fiber.HeaderCacheControl, "no-store")
		c.Set("Pragma", "no-cache")
		c.Set("Referrer-Policy", "no-referrer")
		c.Set("X-Robots-Tag", "noindex, nofollow, noarchive")
	}
	return c.Next()
}

func (s *Server) cfg() *config.Config {
	s.configMu.RLock()
	defer s.configMu.RUnlock()
	return s.config
}

func (s *Server) replaceConfig(next *config.Config) {
	s.configMu.Lock()
	defer s.configMu.Unlock()
	s.config = next
	s.configRevision++
}

func jsonErrorHandler(c *fiber.Ctx, err error) error {
	code := fiber.StatusInternalServerError
	message := "服务暂时不可用，请稍后重试。"
	payload := fiber.Map{}
	if e, ok := err.(*codedAPIError); ok {
		code = e.status
		message = e.message
		for key, value := range e.fields {
			payload[key] = value
		}
		payload["code"] = e.code
	} else if e, ok := err.(*fiber.Error); ok {
		code = e.Code
		message = e.Message
		message = localizedHTTPError(code, message)
	}
	// 非业务错误不直接回传底层 err.Error，避免文件路径、SQL 或系统细节出现在客户端。
	payload["error"] = message
	return c.Status(code).JSON(payload)
}

func (s *Server) routes(app *fiber.App) {
	// /api 是登录态接口，/t 是公开分享接口；公开下载也走票据，避免 GET 预览直接消耗次数。
	app.Get("/api/health/live", s.healthLive)
	app.Get("/api/health/ready", s.healthReady)
	app.Get("/api/health", s.healthReady)
	s.publicRoutes(app)
	s.sessionFileRoutes(app)
	if s.chatEnabled() {
		s.chatRoutes(app)
	}
	if s.visitor != nil {
		app.Get("/api/auth/options", s.visitor.options)
		app.Post("/api/auth/visit", s.visit)
		// Don't let an unknown API route fall through to the SPA shell.
		app.Use("/api", func(*fiber.Ctx) error { return fiber.ErrNotFound })
		return
	}
	s.accountRoutes(app)
	app.Post("/api/auth/login", s.login)
	app.Post("/api/auth/admin-login", s.adminLogin)
	s.accountServiceRoutes(app)
}

func (s *Server) sessionFileRoutes(app *fiber.App) {
	// Allow a grid's two requests and one explicit preview, but allocate
	// full-size decoder buffers for only one of them at a time.
	s.previewSlots = make(chan struct{}, 3)
	app.Get("/api/auth/me", s.auth(s.me))
	app.Post("/api/auth/heartbeat", s.auth(s.heartbeat))
	app.Post("/api/auth/logout", s.auth(s.logout))
	app.Get("/api/dirs", s.auth(s.dirs))
	app.Get("/api/upload-policy", s.auth(s.uploadPolicy))
	app.Get("/api/files/list", s.auth(s.listFiles))
	app.Get("/api/files/preview", s.auth(s.previewFile))
	app.Get("/api/files/download", s.auth(s.downloadFile))
	app.Post("/api/files/download-lease", s.auth(s.createDownloadLease))
	app.Get("/api/files/download-by-lease", s.downloadByLease)
	app.Post("/api/files/upload-lease", s.auth(s.createUploadLease))
	app.Post("/api/files/upload-raw-by-lease", s.uploadRawByLease)
	app.Post("/api/files/upload-by-lease", s.uploadByLease)
}

func (s *Server) chatRoutes(app *fiber.App) {
	app.Get("/api/chat/capabilities", s.auth(s.chatCapabilities))
	app.Get("/api/chat/messages", s.auth(s.chatMessages))
	app.Get("/api/chat/changes", s.auth(s.chatChanges))
	app.Post("/api/chat/messages", s.auth(s.createChatMessage))
	app.Post("/api/chat/messages/:id/withdraw", s.auth(s.withdrawChatMessage))
}

func (s *Server) accountServiceRoutes(app *fiber.App) {
	app.Post("/api/files/upload", s.auth(s.uploadFiles))
	app.Get("/api/admin/chat/messages", s.adminOnly(s.adminChatMessages))
	app.Get("/api/admin/chat/changes", s.adminOnly(s.adminChatChanges))
	app.Delete("/api/admin/chat/messages/:id", s.adminOnly(s.deleteChatMessage))
	app.Post("/api/admin/chat/messages/batch-delete", s.adminOnly(s.batchDeleteChatMessages))
	app.Post("/api/admin/chat/messages/clear", s.adminOnly(s.clearChatMessages))
	app.Get("/api/transfers/active", s.adminOnly(s.activeTransfers))
	app.Post("/api/transfers/:id/cancel", s.adminOnly(s.cancelTransfer))
	app.Get("/api/tokens", s.adminOnly(s.listTokens))
	app.Get("/api/share-origins", s.adminOnly(s.shareOrigins))
	app.Post("/api/tokens", s.adminOnly(s.createToken))
	app.Post("/api/tokens/:id/revoke", s.adminOnly(s.revokeToken))
	app.Delete("/api/tokens/:id", s.adminOnly(s.deleteToken))
	app.Get("/api/audit/logs", s.adminOnly(s.auditLogs))
	app.Get("/api/admin/audit", s.adminOnly(s.auditLogs))
	app.Get("/api/config", s.adminOnly(s.safeConfig))
	app.Put("/api/config/upload-policy", s.adminOnly(s.updateUploadPolicy))
	app.Get("/api/config/file-picker/roots", s.adminOnly(s.filePickerRoots))
	app.Get("/api/config/file-picker/list", s.adminOnly(s.filePickerList))
	app.Post("/api/config/file-picker/validate", s.adminOnly(s.filePickerValidate))
	app.Post("/api/config/file-picker/resolve", s.adminOnly(s.filePickerResolve))
	app.Post("/api/config/resources", s.adminOnly(s.createResource))
	app.Put("/api/config/resources/:id", s.adminOnly(s.updateResource))
	app.Delete("/api/config/resources/:id", s.adminOnly(s.deleteResource))
}

func (s *Server) publicRoutes(app *fiber.App) {
	app.Get("/t/upload-operation", s.uploadOperation)
	app.Post("/t/upload-operation/cancel", s.uploadOperation)
	app.Get("/t/:token/info", s.publicTokenInfo)
	app.Get("/t/:token/upload", s.publicUploadPage)
	app.Post("/t/:token/download-lease", s.createPublicDownloadLease)
	app.Post("/t/:token/upload-lease", s.createPublicUploadLease)
	app.Get("/t/download-by-lease", s.downloadByLease)
	app.Post("/t/upload-raw-by-lease", s.publicUploadRawByLease)
	app.Get("/t/:token/download", s.publicDownload)
	app.Post("/t/:token/upload", s.publicUpload)
}

func (s *Server) csrfOriginGuard(c *fiber.Ctx) error {
	// 只拦截会修改状态的 /api 请求；公开 /t 上传下载由令牌自身约束。
	if !isUnsafeMethod(c.Method()) || !strings.HasPrefix(strings.ToLower(c.Path()), "/api/") {
		return c.Next()
	}
	origin := strings.TrimSpace(c.Get("Origin"))
	if origin == "" {
		return c.Next()
	}
	request := s.requestOrigin(c)
	if origin == request {
		return c.Next()
	}
	for _, allowed := range s.cfg().CORS.AllowOrigins {
		if origin == strings.TrimSpace(allowed) {
			return c.Next()
		}
	}
	if s.devMode && sameHostDevelopmentFrontendOrigin(origin, request, s.devFrontendPort) {
		return c.Next()
	}
	s.sampledRequestAudit(c, "csrf_denied", "csrf", "跨站请求来源被拒绝")
	return fiber.ErrForbidden
}

func (s *Server) requestOrigin(c *fiber.Ctx) string {
	proto := "http"
	if c.Context().IsTLS() {
		proto = "https"
	}
	return s.resolveRequestOrigin(socketRemoteIP(c), proto, string(c.Context().Host()), c.Get("X-Forwarded-Proto"), c.Get("X-Forwarded-Host"))
}

func (s *Server) resolveRequestOrigin(remote netip.Addr, proto, hostValue, forwardedProtoValue, forwardedHostValue string) string {
	if s.proxyResolver != nil && s.proxyResolver.isTrusted(remote) {
		if forwardedProto, ok := validForwardedProto(forwardedProtoValue); ok {
			proto = forwardedProto
		}
		if forwardedHost, ok := normalizeOriginHost(forwardedHostValue); ok {
			hostValue = forwardedHost
		}
	}
	host, ok := normalizeOriginHost(hostValue)
	if !ok {
		return ""
	}
	return proto + "://" + host
}

func isUnsafeMethod(method string) bool {
	switch method {
	case fiber.MethodPost, fiber.MethodPut, fiber.MethodPatch, fiber.MethodDelete:
		return true
	default:
		return false
	}
}

func developmentFrontendOrigin(origin string, port int) bool {
	parsed, err := url.Parse(strings.TrimSpace(origin))
	if err != nil || parsed.Scheme != "http" && parsed.Scheme != "https" || parsed.Hostname() == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" || parsed.Path != "" && parsed.Path != "/" {
		return false
	}
	if parsed.Port() != strconv.Itoa(port) {
		return false
	}
	host := strings.ToLower(parsed.Hostname())
	if host == "localhost" {
		return true
	}
	if ip := net.ParseIP(host); ip != nil {
		return ip.IsLoopback() || ip.IsPrivate()
	}
	return false
}

func sameHostDevelopmentFrontendOrigin(origin, request string, port int) bool {
	if !developmentFrontendOrigin(origin, port) {
		return false
	}
	originURL, err := url.Parse(strings.TrimSpace(origin))
	if err != nil {
		return false
	}
	requestURL, err := url.Parse(strings.TrimSpace(request))
	if err != nil {
		return false
	}
	return strings.EqualFold(originURL.Hostname(), requestURL.Hostname())
}

func (s *Server) static(app *fiber.App) {
	staticDir := s.cfg().Web.StaticDir
	_, statErr := os.Stat(staticDir)
	if staticDir == "" || os.IsNotExist(statErr) {
		if web.Available() {
			app.Get("/*", func(c *fiber.Ctx) error {
				asset, ok := web.Lookup(c.Path(), false)
				if !ok {
					return fiber.ErrNotFound
				}
				c.Set("Content-Type", asset.ContentType)
				// A share navigation carries a credential even though it serves
				// the same shell as other routes. Preserve the stricter policy.
				if len(c.Response().Header.Peek("Referrer-Policy")) == 0 {
					c.Set("Cache-Control", asset.CacheControl)
					c.Set("Referrer-Policy", "strict-origin")
				}
				c.Set("X-Content-Type-Options", "nosniff")
				return c.Send(asset.Bytes)
			})
		}
		return
	}
	if statErr != nil {
		return
	}
	app.Static("/", staticDir)
	app.Get("/*", func(c *fiber.Ctx) error {
		// SPA 回退不能吞掉后端接口，否则错误路径会被前端 index.html 掩盖。
		if strings.HasPrefix(c.Path(), "/api") || strings.HasPrefix(c.Path(), "/t/") {
			return fiber.ErrNotFound
		}
		return c.SendFile(filepath.Join(staticDir, "index.html"))
	})
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

func maxInt(values ...int) int {
	max := 0
	for _, v := range values {
		if v > max {
			max = v
		}
	}
	return max
}
