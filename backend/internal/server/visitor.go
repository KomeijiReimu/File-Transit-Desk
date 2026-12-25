package server

import (
	"encoding/json"
	"errors"
	"net/netip"
	"strings"
	"time"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/security"
	"filetrans-backend/internal/store"

	"github.com/gofiber/fiber/v2"
)

// VisitorPolicy is for the host's isolated, in-memory LAN runtime only.
// Address is the bound endpoint, never a client-provided origin or proxy header.
type VisitorPolicy struct {
	PasswordHash string
	Address      string
	Chat         bool
}

const maxVisitorSessions = 1024

// Check the actual SQLite connection, not the host profile's database path.
// Like UploadTempKey, reject a named database. Do this before startup recovery
// can modify an accidentally supplied account store.
func requireVisitorStore(st *store.Store) error {
	if st == nil || st.DB == nil {
		return errors.New("访客服务未初始化。")
	}
	var memory bool
	if err := st.DB.QueryRow(`SELECT file='' AND (SELECT journal_mode FROM pragma_journal_mode)='memory'
		FROM pragma_database_list WHERE name='main'`).Scan(&memory); err != nil || !memory {
		return errors.New("访客服务只能使用独立的内存数据库。")
	}
	var used bool
	if err := st.DB.QueryRow(`SELECT EXISTS(SELECT 1 FROM users) OR EXISTS(SELECT 1 FROM sessions)
		OR EXISTS(SELECT 1 FROM chat_messages) OR EXISTS(SELECT 1 FROM tokens)
		OR EXISTS(SELECT 1 FROM download_leases) OR EXISTS(SELECT 1 FROM upload_leases)
		OR EXISTS(SELECT 1 FROM upload_operations) OR EXISTS(SELECT 1 FROM audit_logs)`).Scan(&used); err != nil || used {
		return errors.New("请为本次共享创建新的访客数据库。")
	}
	return nil
}

// Keep both the retained history and the burst between maintenance runs
// small in RAM. Do not relax stricter host limits or mutate the host profile.
func visitorChatConfig(cfg *config.Config) *config.Config {
	next := *cfg
	c := &next.Chat
	c.RetentionDays = min(c.RetentionDays, 1)
	c.MaxMessages = min(c.MaxMessages, 500)
	c.MaxMessageChars = min(c.MaxMessageChars, 2000)
	c.MaxMessageBytes = min(c.MaxMessageBytes, chatMaxRequestBytes)
	c.SessionMessagesPerMinute = min(c.SessionMessagesPerMinute, 20)
	c.IPMessagesPerMinute = min(c.IPMessagesPerMinute, 60)
	c.GlobalMessagesPerMinute = min(c.GlobalMessagesPerMinute, 120)
	return &next
}

type visitorAccess struct {
	passwordHash string
	address      netip.AddrPort
	chat         bool
}

func newVisitorAccess(policy *VisitorPolicy) (*visitorAccess, error) {
	if policy == nil {
		return nil, nil
	}
	address, err := netip.ParseAddrPort(policy.Address)
	if err != nil || address.Port() == 0 || address.Addr().Zone() != "" {
		return nil, errors.New("访客访问地址无效。")
	}
	if policy.PasswordHash != "" && security.Validate(policy.PasswordHash) != nil {
		return nil, errors.New("访客密码设置无效，请重新设置。")
	}
	return &visitorAccess{passwordHash: policy.PasswordHash, address: address, chat: policy.Chat}, nil
}

func (v *visitorAccess) guard(c *fiber.Ctx) error {
	address := v.address
	if address.Addr().IsUnspecified() {
		// A wildcard listener can serve multiple interfaces. Pin Host to the
		// destination of this connection, not to an arbitrary DNS name.
		local, ok := netip.AddrFromSlice(c.Context().LocalIP())
		if !ok || local.IsUnspecified() {
			return fiber.ErrForbidden
		}
		address = netip.AddrPortFrom(local.Unmap(), address.Port())
	}
	authority := strings.TrimSuffix(address.String(), ":80")
	host := string(c.Request().Header.Host())
	if host != authority && host != address.String() {
		return fiber.ErrForbidden
	}
	origins := c.Request().Header.PeekAll("Origin")
	if len(origins) > 1 || len(origins) == 1 && string(origins[0]) != "http://"+authority {
		return fiber.ErrForbidden
	}
	// Native public-link clients don't send Origin. Cookie-based writes,
	// including the first visit, always require an explicit same-origin POST.
	if strings.HasPrefix(strings.ToLower(c.Path()), "/api/") {
		if isUnsafeMethod(c.Method()) && len(origins) == 0 {
			return fiber.ErrForbidden
		}
		if site := c.Get("Sec-Fetch-Site"); site != "" && site != "same-origin" && site != "none" {
			return fiber.ErrForbidden
		}
	}
	return c.Next()
}

func (v *visitorAccess) access() string {
	if v.passwordHash != "" {
		return "password"
	}
	return "open"
}

func (v *visitorAccess) options(c *fiber.Ctx) error {
	return c.JSON(fiber.Map{
		"access": v.access(), "accountLoginEnabled": false, "registrationEnabled": false,
		"registrationApprovalRequired": false, "totpEnabled": false,
	})
}

func (s *Server) visit(c *fiber.Ctx) error {
	ip := s.clientIP(c)
	if err := s.checkLoginAdmission(c, "visitor", ip); err != nil {
		return err
	}
	if c.Get("Content-Encoding") != "" {
		return fiber.ErrUnsupportedMediaType
	}
	if err := protectAdminLoginBody(c); err != nil {
		return err
	}
	var in struct {
		Password string `json:"password"`
	}
	if body := c.Body(); len(body) != 0 && json.Unmarshal(body, &in) != nil || len(in.Password) > 1024 {
		return fiber.ErrBadRequest
	}
	if s.visitor.passwordHash != "" {
		release, err := s.acquirePasswordSlot(c)
		if err != nil {
			return err
		}
		ok, err := security.Verify(s.visitor.passwordHash, []byte(in.Password))
		release()
		if err != nil {
			return err
		}
		if !ok || in.Password == "" {
			s.recordLoginFailure("visitor", ip)
			return fiber.NewError(fiber.StatusUnauthorized, "访问密码不正确。")
		}
	}
	id, _, err := security.NewToken()
	if err != nil {
		return err
	}
	now := time.Now()
	expires := now.Add(time.Duration(s.cfg().Auth.SessionTTLSeconds) * time.Second)
	sess, err := s.store.CreateVisitorSession(id, now, expires, s.sessionIdleExpiresAt(now, expires), maxVisitorSessions)
	if errors.Is(err, store.ErrVisitorSessionLimit) {
		return newCodedAPIError(fiber.StatusTooManyRequests, "visitor_session_limit", "当前访问会话已达上限，请稍后重试。")
	}
	if err != nil {
		return err
	}
	s.loginLimiter.reset("visitor:" + ip)
	s.setSessionCookie(c, id, expires)
	setSessionLocals(c, sess, sessionBindingForID(sess.ID))
	return s.me(c)
}
