package server

import (
	"database/sql"
	"errors"
	"log"
	"strconv"
	"strings"
	"time"

	"filetrans-backend/internal/security"
	"filetrans-backend/internal/store"

	"github.com/valyala/fasthttp"
)

const deskIP = "127.0.0.1"

type DeskAccountPage struct {
	Users       []store.AccountUser `json:"users"`
	Total       int                 `json:"total"`
	Page        int                 `json:"page"`
	HostGuestID int64               `json:"hostGuestId,omitempty"`
}

func DeskAccounts(st *store.Store, page int) (DeskAccountPage, error) {
	if page < 1 || page > 1000000 {
		return DeskAccountPage{}, errors.New("账号页码无效。")
	}
	users, total, err := st.Accounts("", "", page, 20)
	if err != nil {
		return DeskAccountPage{}, errors.New("无法读取账号列表。")
	}
	out := DeskAccountPage{Users: users, Total: total, Page: page}
	for _, u := range users {
		if u.Username != "guest" {
			continue
		}
		if managed, err := st.IsHostGuest(u.ID); err != nil {
			return DeskAccountPage{}, errors.New("无法确认访客账号。")
		} else if managed {
			out.HostGuestID = u.ID
		}
	}
	return out, nil
}

type DeskAccountChange struct {
	Action   string `json:"action"`
	ID       int64  `json:"id"`
	Username string `json:"username"`
	Password string `json:"password"`
}

func deskAccountError(err error) error {
	if errors.Is(err, store.ErrUsernameTaken) || errors.Is(err, store.ErrAccountChanged) || errors.Is(err, sql.ErrNoRows) {
		return accountStoreError(err)
	}
	return errors.New("无法更新账号，请稍后重试。")
}

// While serving requests, share the password memory budget with web logins.
func (r *Runtime) DeskChangeAccount(in DeskAccountChange) error {
	s := r.server
	if in.Action == "create" || in.Action == "reset" {
		ctx := r.App.AcquireCtx(&fasthttp.RequestCtx{})
		release, err := s.acquirePasswordSlot(ctx)
		r.App.ReleaseCtx(ctx)
		if err != nil {
			return err
		}
		defer release()
	}
	return DeskChangeAccount(s.store, s.cfg().Auth.Admin.Username, in)
}

// The controller serializes local password work when stopped. UpdateAccount
// revokes sessions and leases atomically in either case.
func DeskChangeAccount(st *store.Store, admin string, in DeskAccountChange) error {
	invalid := errors.New("账号操作无效。")
	reserved := errors.New("请在账号登录设置中管理管理员和预留的访客账号。")
	var action, detail string
	if in.Action == "create" {
		if in.ID != 0 {
			return invalid
		}
		user, err := normalizeAccountCreate(accountCreateRequest{Username: in.Username, Password: in.Password})
		if err != nil {
			return err
		}
		if user.Username == "guest" || strings.EqualFold(user.Username, admin) {
			return reserved
		}
		hash, err := security.Hash([]byte(user.Password))
		if err != nil {
			return errors.New("无法设置密码，请重试。")
		}
		if _, err := st.CreateAccount(user.Username, user.DisplayName, hash, "active"); err != nil {
			return deskAccountError(err)
		}
		action, detail = "account_create", "本机创建账号："+user.Username
	} else {
		if in.ID < 1 || in.Username != "" || in.Action != "reset" && in.Password != "" {
			return invalid
		}
		// The bootstrap administrator has no users row. A historical name
		// collision does not make an ordinary account ID an administrator.
		managed, err := st.IsHostGuest(in.ID)
		if err != nil {
			return deskAccountError(err)
		}
		if managed {
			return reserved
		}
		var hash string
		var status *string
		detail = "本机操作账号 ID：" + strconv.FormatInt(in.ID, 10)
		switch in.Action {
		case "reset":
			if err := validateAccountPassword(in.Password); err != nil {
				return err
			}
			hash, err = security.Hash([]byte(in.Password))
			if err != nil {
				return errors.New("无法设置密码，请重试。")
			}
			action = "account_password_reset"
		case "enable", "disable", "delete":
			next := map[string]string{"enable": "active", "disable": "disabled", "delete": "deleted"}[in.Action]
			status = &next
			action = "account_update"
			if in.Action == "delete" {
				action = "account_delete"
			}
			detail += "，状态：" + next
		default:
			return invalid
		}
		if _, err := st.UpdateAccount(in.ID, nil, status, hash, nil); err != nil {
			return deskAccountError(err)
		}
	}
	if err := st.Audit(action, deskIP, detail); err != nil {
		log.Printf("[CRITICAL] event=desk_audit_failed action=%s", action)
	}
	return nil
}

type DeskEvent struct {
	Action      string    `json:"action"`
	ActionLabel string    `json:"actionLabel"`
	IP          string    `json:"ip"`
	CreatedAt   time.Time `json:"createdAt"`
	Detail      string    `json:"detail"`
}

type DeskActivity struct {
	Sessions []store.DeskSession `json:"sessions"`
	Events   []DeskEvent         `json:"events"`
}

func (r *Runtime) DeskActivity() (DeskActivity, error) {
	sessions, err := r.store.DeskSessions(r.server.visitor != nil, time.Now())
	if err != nil {
		return DeskActivity{}, errors.New("无法读取有效会话。")
	}
	logs, err := r.store.AuditLogs(50)
	if err != nil {
		return DeskActivity{}, errors.New("无法读取最近的活动。")
	}
	events := make([]DeskEvent, 0, len(logs))
	for _, entry := range logs {
		events = append(events, DeskEvent{Action: entry.Action, ActionLabel: actionLabel(entry.Action), IP: entry.IP, CreatedAt: entry.CreatedAt, Detail: entry.Detail})
	}
	return DeskActivity{sessions, events}, nil
}

type DeskMessage struct {
	ID        int64     `json:"id"`
	Author    string    `json:"author"`
	Body      string    `json:"body"`
	CreatedAt time.Time `json:"createdAt"`
	Mine      bool      `json:"mine"`
}

// Separate from both account:<id> and HTTP session digests. A web admin's
// message is not automatically the local operator's own message.
const deskChatAuthor = "desk:admin"

func (r *Runtime) DeskMessages() ([]DeskMessage, error) {
	if !r.server.chatEnabled() {
		return nil, errors.New("本次共享未开启文字交换。")
	}
	messages, _, err := r.store.ChatMessages(0, chatDefaultPageSize)
	if err != nil {
		return nil, errors.New("无法读取消息。")
	}
	out := make([]DeskMessage, 0, len(messages))
	for _, m := range messages {
		if body := chatProjectedBody(m, false); body != nil {
			out = append(out, DeskMessage{m.ID, r.server.chatDisplayTag(m.AuthorRole, m.AuthorTag), *body, m.CreatedAt, m.AuthorKey == deskChatAuthor})
		}
	}
	return out, nil
}

func (r *Runtime) DeskSend(body string) error {
	s := r.server
	if !s.chatEnabled() {
		return errors.New("本次共享未开启文字交换。")
	}
	cfg := s.cfg().Chat
	body, err := validateChatText(body, cfg.MaxMessageChars, cfg.MaxMessageBytes)
	if err != nil {
		return err
	}
	// Share the web endpoint's limiter, which sets Retry-After on rejection.
	ctx := r.App.AcquireCtx(&fasthttp.RequestCtx{})
	defer r.App.ReleaseCtx(ctx)
	if err := s.checkChatSendRate(ctx, deskChatAuthor, deskIP); err != nil {
		return err
	}
	_, _, err = r.store.CreateChatMessage(s.chatInput(deskChatAuthor, "admin", deskIP, body, s.chatCurrentTime()))
	if err != nil {
		return errors.New("消息发送失败，请重试。")
	}
	return nil
}

type DeskLink struct {
	ID        int64      `json:"id"`
	Type      string     `json:"type"`
	DirID     string     `json:"dirId"`
	Path      string     `json:"path"`
	ExpiresAt *time.Time `json:"expiresAt"`
	MaxUses   int        `json:"maxUses"`
	Uses      int        `json:"uses"`
	Valid     bool       `json:"valid"`
	Revoked   bool       `json:"revoked"`
	Reason    string     `json:"reason"`
}

func (r *Runtime) DeskLinks() ([]DeskLink, error) {
	s := r.server
	s.transferGateMu.RLock()
	defer s.transferGateMu.RUnlock()
	tokens, err := s.managedTokens()
	if err != nil {
		return nil, errors.New("无法读取分享链接。")
	}
	out := make([]DeskLink, 0, len(tokens))
	for _, t := range tokens {
		out = append(out, DeskLink{
			ID: t.ID, Type: t.Type, DirID: t.DirID, Path: t.Path, ExpiresAt: t.ExpiresAt,
			MaxUses: t.MaxUses, Uses: t.Uses, Valid: t.Valid, Revoked: t.Revoked, Reason: t.Reason,
		})
	}
	return out, nil
}

func (r *Runtime) DeskRevoke(id int64) error {
	if id <= 0 {
		return errors.New("请选择要撤销的链接。")
	}
	s := r.server
	s.transferGateMu.Lock()
	defer s.transferGateMu.Unlock()
	key := strconv.FormatInt(id, 10)
	if err := s.store.RevokeTokenAndLeases(key); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return errors.New("分享链接不存在。")
		}
		return errors.New("无法撤销分享链接。")
	}
	s.criticalAudit("token_revoke", deskIP, "本机撤销分享链接 #"+key)
	return nil
}
