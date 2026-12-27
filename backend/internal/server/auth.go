package server

import (
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"errors"
	"io"
	"strings"
	"sync"
	"time"

	"filetrans-backend/internal/security"
	"filetrans-backend/internal/store"

	"github.com/gofiber/fiber/v2"
	"github.com/pquerna/otp"
	"github.com/pquerna/otp/totp"
)

type loginLimiter struct {
	mu       sync.Mutex
	attempts map[string]loginAttempt
}

type loginAttempt struct {
	count      int
	windowFrom time.Time
	blockedTil time.Time
}

func (s *Server) sessionCookieName() string {
	if s.visitor != nil {
		return "visitor_sid"
	}
	return "sid"
}

func (s *Server) auth(next fiber.Handler) fiber.Handler {
	return func(c *fiber.Ctx) error {
		id := c.Cookies(s.sessionCookieName())
		if id == "" {
			s.sampledRequestAudit(c, "unauthorized", "", "缺少会话凭据")
			return fiber.ErrUnauthorized
		}
		var sess store.Session
		var err error
		generation := s.totpGeneration.Load()
		if s.lookupSession != nil {
			sess, err = s.lookupSession(id)
		} else {
			sess, err = s.store.Session(id)
		}
		if err == nil && !s.acceptsSession(sess) {
			err = sql.ErrNoRows
		}
		if err == nil && isTOTPSession(sess) {
			if generation != s.totpGeneration.Load() {
				err = sql.ErrNoRows
			}
			c.Locals("totpGeneration", generation)
		}
		now := time.Now()
		grace := time.Duration(s.cfg().Auth.IdleGraceSeconds) * time.Second
		absoluteValid := err == nil && now.Before(sess.ExpiresAt)
		idleValid := err == nil && now.Before(sess.IdleExpiresAt)
		idleRecoverable := absoluteValid && !idleValid && grace > 0 && now.Before(sess.IdleExpiresAt.Add(grace))
		binding := ""
		if err == nil {
			binding = sessionBindingForID(sess.ID)
		}
		expectedBinding := strings.TrimSpace(c.Get(sessionBindingHeader))
		if absoluteValid && expectedBinding != "" && !sessionBindingEqual(expectedBinding, binding) {
			s.sampledRequestAudit(c, "session_subject_changed", "auth", "会话主体绑定不匹配")
			return newCodedAPIError(fiber.StatusConflict, "session_subject_changed", "登录身份已变化，请重新确认登录状态。")
		}
		if idleRecoverable && c.Path() == "/api/auth/heartbeat" {
			// 只允许心跳在短宽限期内恢复会话，普通业务请求不能借宽限继续访问文件。
			idleValid = true
		}
		if !absoluteValid || !idleValid {
			if id != "" && !idleRecoverable {
				s.clearSessionCookie(c)
			}
			s.sampledRequestAudit(c, "unauthorized", "", "会话无效或已过期")
			if idleRecoverable {
				return newCodedAPIErrorWithFields(fiber.StatusUnauthorized, "session_idle_recoverable", "会话因空闲已过期，可在宽限期内恢复。", fiber.Map{"sessionBinding": binding})
			}
			return fiber.ErrUnauthorized
		}
		setSessionLocals(c, sess, binding)
		return next(c)
	}
}

func isTOTPSession(sess store.Session) bool {
	return sess.AuthMethod == "totp" || sess.AuthMethod == "legacy" && sess.Role == "user" && !sess.UserID.Valid
}

func (s *Server) acceptsSession(sess store.Session) bool {
	if s.visitor != nil {
		return sess.AuthMethod == "visitor" && sess.Role == "user" && !sess.UserID.Valid
	}
	if s.disableRemoteAdmin && (sess.Role == "admin" || sess.AuthMethod == "admin") {
		return false
	}
	if isTOTPSession(sess) {
		return s.cfg().Accounts.TOTPEnabled && sess.Role == "user" && !sess.UserID.Valid
	}
	return sess.AuthMethod != "visitor"
}

func setSessionLocals(c *fiber.Ctx, sess store.Session, binding string) {
	c.Locals("sessionID", sess.ID)
	c.Locals("sessionExpiresAt", sess.ExpiresAt)
	c.Locals("sessionIdleExpiresAt", sess.IdleExpiresAt)
	c.Locals("sessionBinding", binding)
	c.Locals("role", sess.Role)
	c.Locals("name", sess.Name)
	c.Locals("authMethod", sess.AuthMethod)
	c.Locals("accountKey", sess.AccountKey)
	c.Locals("authVersion", sess.AuthVersion)
	c.Locals("username", sess.Username)
	if sess.UserID.Valid {
		c.Locals("userID", sess.UserID.Int64)
	}
}

func (s *Server) adminOnly(next fiber.Handler) fiber.Handler {
	return s.auth(func(c *fiber.Ctx) error {
		if c.Locals("role") != "admin" {
			s.sampledRequestAudit(c, "forbidden", "", "管理员权限不足")
			return fiber.ErrForbidden
		}
		return next(c)
	})
}

func (s *Server) login(c *fiber.Ctx) error {
	if !s.cfg().Accounts.TOTPEnabled {
		return fiber.NewError(403, "动态验证码登录已关闭。")
	}
	ip := s.clientIP(c)
	if err := s.checkLoginAdmission(c, "user", ip); err != nil {
		return err
	}
	var in struct {
		Code string `json:"code"`
	}
	if err := c.BodyParser(&in); err != nil {
		s.recordLoginFailure("user", ip)
		return fiber.ErrBadRequest
	}
	in.Code = normalizeLoginCode(in.Code)
	if len(in.Code) != 6 {
		s.recordLoginFailure("user", ip)
		return fiber.NewError(fiber.StatusBadRequest, "请输入 6 位动态验证码。")
	}
	// Don't mint a session between the web policy's revocation and publish.
	s.configWriteMu.Lock()
	defer s.configWriteMu.Unlock()
	if !s.cfg().Accounts.TOTPEnabled {
		return fiber.NewError(403, "动态验证码登录已关闭。")
	}
	if !s.validateLoginCode(in.Code) {
		s.recordLoginFailure("user", ip)
		s.criticalAudit("login_failed", ip, "")
		return fiber.NewError(fiber.StatusUnauthorized, "动态验证码无效，请确认设备时间已同步后重试。")
	}
	s.loginLimiter.reset("user:" + ip)
	id, _, err := security.NewToken()
	if err != nil {
		return err
	}
	now := time.Now()
	expiresAt := now.Add(time.Duration(s.cfg().Auth.SessionTTLSeconds) * time.Second)
	idleExpiresAt := s.sessionIdleExpiresAt(now, expiresAt)
	if err := s.store.CreateSessionWithIdle(id, expiresAt, idleExpiresAt, "user", ""); err != nil {
		return err
	}
	sess, err := s.store.Session(id)
	if err != nil {
		return err
	}
	s.setSessionCookie(c, id, expiresAt)
	s.criticalAudit("login_success", ip, "")
	return c.JSON(fiber.Map{"authenticated": true, "role": "user", "authMethod": "totp", "expiresAt": expiresAt, "idleExpiresAt": idleExpiresAt, "sessionBinding": sessionBindingForID(sess.ID)})
}

func (s *Server) adminLogin(c *fiber.Ctx) error {
	if s.disableRemoteAdmin {
		return fiber.NewError(fiber.StatusForbidden, "已关闭网页管理员登录，请在主控端管理。")
	}
	ip := s.clientIP(c)
	if err := s.checkLoginAdmission(c, "admin", ip); err != nil {
		return err
	}
	if err := protectAdminLoginBody(c); err != nil {
		s.recordLoginFailure("admin", ip)
		return err
	}
	var in struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if err := c.BodyParser(&in); err != nil {
		s.recordLoginFailure("admin", ip)
		return fiber.ErrBadRequest
	}
	valid, capacityExhausted := s.validateAdminLogin(in.Username, in.Password)
	if capacityExhausted {
		c.Set("Retry-After", "1")
		return newCodedAPIError(fiber.StatusServiceUnavailable, "auth_capacity_exhausted", "管理员认证繁忙，请稍后重试。")
	}
	if !valid {
		s.recordLoginFailure("admin", ip)
		s.criticalAudit("login_failed", ip, "管理员登录")
		return fiber.NewError(fiber.StatusUnauthorized, "管理员账号或密码不正确。")
	}
	s.loginLimiter.reset("admin:" + ip)
	id, _, err := security.NewToken()
	if err != nil {
		return err
	}
	now := time.Now()
	expiresAt := now.Add(time.Duration(s.cfg().Auth.SessionTTLSeconds) * time.Second)
	idleExpiresAt := s.sessionIdleExpiresAt(now, expiresAt)
	if err := s.store.CreateSessionWithIdle(id, expiresAt, idleExpiresAt, "admin", in.Username); err != nil {
		return err
	}
	sess, err := s.store.Session(id)
	if err != nil {
		return err
	}
	s.setSessionCookie(c, id, expiresAt)
	s.criticalAudit("login_success", ip, "管理员登录")
	return c.JSON(fiber.Map{"authenticated": true, "role": "admin", "authMethod": "admin", "name": in.Username, "expiresAt": expiresAt, "idleExpiresAt": idleExpiresAt, "sessionBinding": sessionBindingForID(sess.ID)})
}

const maxAdminLoginBodyBytes = 4096

func protectAdminLoginBody(c *fiber.Ctx) error {
	rejectLarge := func() error {
		return newCodedAPIError(fiber.StatusRequestEntityTooLarge, "auth_request_too_large", "请求内容过大。")
	}
	if contentLength := c.Request().Header.ContentLength(); contentLength > maxAdminLoginBodyBytes {
		return rejectLarge()
	}
	if stream := c.Request().BodyStream(); stream != nil {
		body, err := io.ReadAll(io.LimitReader(stream, maxAdminLoginBodyBytes+1))
		if err != nil {
			return newCodedAPIError(fiber.StatusBadRequest, "auth_request_invalid", "请求内容无效。")
		}
		if len(body) > maxAdminLoginBodyBytes {
			return rejectLarge()
		}
		c.Request().SetBodyRaw(body)
		return nil
	}
	if len(c.Body()) > maxAdminLoginBodyBytes {
		return rejectLarge()
	}
	return nil
}

func newAdminVerifySlots(limit int) chan struct{} {
	if limit <= 0 {
		limit = 2
	}
	return make(chan struct{}, limit)
}

func (s *Server) validateAdminLogin(username, password string) (bool, bool) {
	cfg := s.cfg()
	var providedUsername, expectedUsername [128]byte
	copy(providedUsername[:], []byte(username))
	copy(expectedUsername[:], []byte(cfg.Auth.Admin.Username))
	usernameValid := len(username) <= len(providedUsername) && subtle.ConstantTimeCompare(providedUsername[:], expectedUsername[:]) == 1 && subtle.ConstantTimeEq(int32(len(username)), int32(len(cfg.Auth.Admin.Username))) == 1
	if len(password) > 1024 {
		return false, false
	}
	passwordValid := false
	if cfg.Auth.Admin.PasswordHash != "" {
		if s.adminVerifySlots != nil {
			select {
			case s.adminVerifySlots <- struct{}{}:
				defer func() { <-s.adminVerifySlots }()
			default:
				return false, true
			}
		}
		verify := security.Verify
		if s.verifyAdminPHC != nil {
			verify = s.verifyAdminPHC
		}
		ok, err := verify(cfg.Auth.Admin.PasswordHash, []byte(password))
		passwordValid = err == nil && ok
	} else {
		sum := sha256.Sum256([]byte(password))
		expected, err := hex.DecodeString(cfg.Auth.Admin.PasswordSHA256)
		passwordValid = err == nil && subtle.ConstantTimeCompare(sum[:], expected) == 1
	}
	return usernameValid && passwordValid, false
}

func (s *Server) validateLoginCode(code string) bool {
	code = normalizeLoginCode(code)
	if s.cfg().Auth.TOTPSecret == "" {
		return s.devMode && s.cfg().Auth.DevAllowFixedCode && code == "000000"
	}
	ok, err := totp.ValidateCustom(code, s.cfg().Auth.TOTPSecret, time.Now(), totp.ValidateOpts{
		Period:    30,
		Skew:      1,
		Digits:    otp.DigitsSix,
		Algorithm: otp.AlgorithmSHA1,
	})
	return err == nil && ok
}

func normalizeLoginCode(code string) string {
	var b strings.Builder
	for _, r := range code {
		if r >= '0' && r <= '9' {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func (s *Server) clientIP(c *fiber.Ctx) string {
	remote := socketRemoteIP(c)
	if s.devMode {
		if address, ok := devClientIP(c, remote); ok {
			return address
		}
	}
	if s.proxyResolver != nil {
		return s.proxyResolver.resolveClientIP(c)
	}
	return remote.String()
}

func (s *Server) setSessionCookie(c *fiber.Ctx, value string, expiresAt time.Time) {
	c.Cookie(&fiber.Cookie{
		Name:     s.sessionCookieName(),
		Value:    value,
		Path:     "/",
		HTTPOnly: true,
		Secure:   s.cfg().Auth.CookieSecure,
		SameSite: "Lax",
		Expires:  expiresAt,
	})
}

func (s *Server) clearSessionCookie(c *fiber.Ctx) {
	c.Cookie(&fiber.Cookie{
		Name:     s.sessionCookieName(),
		Value:    "",
		Path:     "/",
		HTTPOnly: true,
		Secure:   s.cfg().Auth.CookieSecure,
		SameSite: "Lax",
		Expires:  time.Unix(0, 0),
	})
}

func (s *Server) me(c *fiber.Ctx) error {
	out := fiber.Map{"authenticated": true, "role": c.Locals("role")}
	out["authMethod"] = c.Locals("authMethod")
	if s.visitor != nil {
		out["access"] = s.visitor.access()
		out["visitorChat"] = s.visitor.chat
	}
	if id, ok := c.Locals("userID").(int64); ok {
		out["userId"] = id
		out["username"] = c.Locals("username")
		username, _ := c.Locals("username").(string)
		if managed, err := s.hostGuest(id, username); err != nil {
			return err
		} else if managed {
			out["hostGuest"] = true
		}
	}
	if binding, ok := c.Locals("sessionBinding").(string); ok && binding != "" {
		out["sessionBinding"] = binding
	}
	if expiresAt, ok := c.Locals("sessionExpiresAt").(time.Time); ok {
		out["expiresAt"] = expiresAt
	}
	if idleExpiresAt, ok := c.Locals("sessionIdleExpiresAt").(time.Time); ok {
		out["idleExpiresAt"] = idleExpiresAt
	}
	if name, ok := c.Locals("name").(string); ok && name != "" {
		out["name"] = name
	}
	return c.JSON(out)
}

func (s *Server) heartbeat(c *fiber.Ctx) error {
	now := time.Now()
	expiresAt, ok := c.Locals("sessionExpiresAt").(time.Time)
	if !ok {
		return fiber.ErrUnauthorized
	}
	idleExpiresAt := s.sessionIdleExpiresAt(now, expiresAt)
	// 心跳只在前端确认用户活跃时发送，用来延长空闲登录态；已开始的下载不依赖这个状态。
	if err := s.store.TouchSession(c.Cookies(s.sessionCookieName()), now, idleExpiresAt); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return fiber.ErrUnauthorized
		}
		return err
	}
	return c.JSON(fiber.Map{"ok": true, "idleExpiresAt": idleExpiresAt, "sessionBinding": c.Locals("sessionBinding")})
}

func (s *Server) logout(c *fiber.Ctx) error {
	if err := s.store.DeleteSession(c.Cookies(s.sessionCookieName())); err != nil {
		return err
	}
	s.clearSessionCookie(c)
	_ = s.store.Audit("logout", s.clientIP(c), "退出登录")
	return c.JSON(fiber.Map{"ok": true})
}

func (s *Server) sessionIdleExpiresAt(now, absoluteExpiresAt time.Time) time.Time {
	idleExpiresAt := now.Add(time.Duration(s.cfg().Auth.IdleTimeoutSeconds) * time.Second)
	if idleExpiresAt.After(absoluteExpiresAt) {
		return absoluteExpiresAt
	}
	return idleExpiresAt
}

func newLoginLimiter() *loginLimiter {
	return &loginLimiter{attempts: map[string]loginAttempt{}}
}

func (l *loginLimiter) reserve(key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	l.cleanupLocked(now)
	attempt := l.attempts[key]
	if !attempt.blockedTil.IsZero() && now.Before(attempt.blockedTil) {
		return false
	}
	if attempt.windowFrom.IsZero() || now.Sub(attempt.windowFrom) > loginLimitWindow {
		// 旧窗口外的失败次数不再参与限速，避免偶发错误长期影响登录。
		attempt = loginAttempt{windowFrom: now}
	}
	attempt.count++
	if attempt.count > loginMaxFailures {
		attempt.blockedTil = now.Add(loginBlockFor)
		attempt.count = 0
		attempt.windowFrom = now
		l.attempts[key] = attempt
		return false
	}
	l.attempts[key] = attempt
	return true
}

func (l *loginLimiter) retryAfter(key string) time.Duration {
	l.mu.Lock()
	defer l.mu.Unlock()
	remaining := time.Until(l.attempts[key].blockedTil)
	if remaining <= 0 {
		return time.Second
	}
	return remaining
}

func (l *loginLimiter) cleanupLocked(now time.Time) {
	for key, attempt := range l.attempts {
		if !attempt.blockedTil.IsZero() && now.Before(attempt.blockedTil) {
			continue
		}
		if now.Sub(attempt.windowFrom) > loginLimitWindow {
			delete(l.attempts, key)
		}
	}
}

func (l *loginLimiter) reset(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.attempts, key)
}

func bearerToken(header string) string {
	fields := strings.Fields(strings.TrimSpace(header))
	if len(fields) == 2 && strings.EqualFold(fields[0], "Bearer") {
		return strings.TrimSpace(fields[1])
	}
	return ""
}
