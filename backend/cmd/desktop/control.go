package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"os"
	"runtime"
	"strings"
	"sync"
	"time"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/fsutil"
	"filetrans-backend/internal/host"
	"filetrans-backend/internal/security"
	"filetrans-backend/web"
	"github.com/pquerna/otp/totp"
)

// The local control plane must stay available even while the data plane
// is stopped, changing ports, or draining existing transfers. It never
// accepts LAN cookies, proxy headers or CORS origins as proof of ownership.
type control struct {
	// Requests hold a read lock for a single generation. Only an explicit
	// storage change can replace the engine and its exclusive database lock.
	dataMu                     sync.RWMutex
	windowMu                   sync.Mutex
	plan                       storagePlan
	fixedRoot                  bool
	lock                       *os.File
	engine                     *host.Controller
	address                    string
	dataDir, pendingFile       string
	quit                       func()
	mu                         sync.Mutex
	keyHash, sessionHash       string
	keyExpires, sessionExpires time.Time
	dropPage                   *dropDocument // protected by mu; only a live native document can publish one
	dropChecking               bool
	picking                    chan struct{}
}

func (c *control) windowExpired() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := time.Now()
	if c.keyHash != "" {
		return !now.Before(c.keyExpires)
	}
	return c.sessionHash != "" && !now.Before(c.sessionExpires)
}

func (c *control) launchURL() (string, error) {
	key, digest, err := security.NewToken()
	if err != nil {
		return "", err
	}
	c.mu.Lock()
	if c.dropPage != nil {
		clear(c.dropPage.entries)
	}
	c.dropPage = nil
	c.keyHash, c.keyExpires = digest, time.Now().Add(2*time.Minute)
	c.mu.Unlock()
	return "http://" + c.address + "/control#key=" + key, nil
}

func (c *control) exchange(key string) (string, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if time.Now().After(c.keyExpires) || security.ValidateToken(key, c.keyHash) != nil {
		return "", false
	}
	plain, digest, err := security.NewToken()
	if err != nil {
		return "", false
	}
	c.keyHash = ""
	c.sessionHash, c.sessionExpires = digest, time.Now().Add(12*time.Hour)
	return plain, true
}

func (c *control) authorized(header string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.authorizedLocked(header)
}

func (c *control) authorizedLocked(header string) bool {
	value, ok := strings.CutPrefix(header, "Bearer ")
	return ok && time.Now().Before(c.sessionExpires) && security.ValidateToken(value, c.sessionHash) == nil
}

func respond(w http.ResponseWriter, code int, data any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(data)
}

func reject(w http.ResponseWriter, code int, message string) {
	respond(w, code, map[string]string{"error": message})
}

func parseBody(w http.ResponseWriter, r *http.Request, target any) bool {
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
	d.DisallowUnknownFields()
	if d.Decode(target) != nil || d.Decode(&struct{}{}) != io.EOF {
		reject(w, 400, "请求格式有误。")
		return false
	}
	return true
}

func (c *control) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cross-Origin-Opener-Policy", "same-origin")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("Content-Security-Policy", "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; form-action 'self'")
	origin := r.Header.Get("Origin")
	if r.Host != c.address || len(r.Header.Values("Origin")) > 1 || (origin != "" || r.Method == http.MethodPost) && origin != "http://"+c.address {
		reject(w, 403, "请从本机重新打开控制中心。")
		return
	}
	path, api := strings.CutPrefix(r.URL.Path, "/control/api/")
	if !api {
		asset, ok := web.Lookup(r.URL.Path, true)
		if !ok || r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.NotFound(w, r)
			return
		}
		h.Set("Content-Type", asset.ContentType)
		if r.URL.Path != "/control" {
			h.Set("Cache-Control", asset.CacheControl)
		}
		_, _ = w.Write(asset.Bytes)
		return
	}
	if path != "storage" || r.Method != http.MethodPost {
		c.dataMu.RLock()
		defer c.dataMu.RUnlock()
	}
	if r.Method == http.MethodPost {
		media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if path == "import" && err == nil && media == "application/octet-stream" && c.authorized(r.Header.Get("Authorization")) {
			if c.engine == nil {
				reject(w, 409, "请先选择数据目录。")
				return
			}
			c.importFile(w, r)
			return
		}
		if err != nil || media != "application/json" {
			reject(w, 415, "请使用 JSON 格式。")
			return
		}
	}
	if r.Method == http.MethodPost && path == "exchange" {
		var input struct {
			Key string `json:"key"`
		}
		if !parseBody(w, r, &input) {
			return
		}
		if session, ok := c.exchange(input.Key); ok {
			respond(w, 200, map[string]string{"session": session})
			return
		}
		reject(w, 401, "启动链接已失效，请重新打开控制中心。")
		return
	}
	if !c.authorized(r.Header.Get("Authorization")) {
		reject(w, 401, "请重新打开控制中心。")
		return
	}
	if path == "storage" && r.Method == http.MethodPost {
		c.chooseStorage(w, r)
		return
	}
	if c.engine == nil && path != "storage" && path != "system" && path != "quit" && path != "pick" {
		reject(w, 409, "请先选择数据目录。")
		return
	}
	if c.engine != nil && c.management(w, r, path) {
		return
	}
	if r.Method == http.MethodGet {
		switch path {
		case "inbox":
			c.inbox(w)
		case "storage":
			respond(w, 200, struct {
				storagePlan
				Fixed bool `json:"fixed"`
			}{c.plan, c.fixedRoot})
		case "system":
			c.mu.Lock()
			pending := c.pendingFile
			c.pendingFile = ""
			c.mu.Unlock()
			respond(w, 200, map[string]any{"version": version, "platform": runtime.GOOS, "autostartSupported": runtime.GOOS == "windows", "autostart": autostartEnabled(), "contextMenuSupported": runtime.GOOS == "windows", "contextMenu": contextMenuEnabled(), "pendingFile": pending})
		case "transfers":
			respond(w, 200, map[string]any{"items": c.engine.Transfers()})
		case "update":
			checkUpdate(w, r)
		case "state":
			respond(w, 200, c.engine.State())
		case "profile":
			settings, err := c.engine.Profile(r.URL.Query().Get("mode"))
			if err != nil {
				reject(w, 400, err.Error())
				return
			}
			respond(w, 200, settings)
		default:
			reject(w, 404, "没有此操作。")
		}
		return
	}
	if r.Method != http.MethodPost {
		reject(w, 405, "不支持此操作。")
		return
	}
	c.change(w, r, path)
}

func (c *control) change(w http.ResponseWriter, r *http.Request, path string) {
	// Even commands without arguments send {}. Don't change lifecycle state
	// on a partial request: closing a connection with unread bytes can also
	// reset it before the caller receives the response.
	if path == "start" || path == "stop" || path == "stop-now" || path == "quit" || path == "totp-setup" {
		var command *struct{}
		if !parseBody(w, r, &command) {
			return
		}
		if command == nil {
			reject(w, http.StatusBadRequest, "请求格式有误。")
			return
		}
	}
	var err error
	switch path {
	case "totp-setup":
		// Generate a new candidate only. Never export the configured key.
		key, err := totp.Generate(totp.GenerateOpts{Issuer: "File Transit Desk", AccountName: "Desk", SecretSize: 20})
		if err != nil {
			reject(w, http.StatusInternalServerError, "无法生成配对密钥，请重试。")
			return
		}
		respond(w, http.StatusOK, map[string]string{"secret": key.Secret(), "uri": key.URL()})
		return
	case "save":
		var settings struct {
			host.Settings
			DropID     dropID  `json:"dropId"`
			TOTPSecret *string `json:"totpSecret"`
			TOTPCode   *string `json:"totpCode"`
		}
		if !parseBody(w, r, &settings) {
			return
		}
		if settings.Revision == "" {
			reject(w, http.StatusConflict, "请重新打开设置，确认最新内容后再保存。")
			return
		}
		if settings.TOTPSecret != nil || settings.TOTPCode != nil {
			if settings.TOTPSecret == nil || *settings.TOTPSecret == "" || settings.TOTPCode == nil || *settings.TOTPCode == "" {
				reject(w, http.StatusBadRequest, "请提供配对密钥和 6 位动态码。")
				return
			}
			settings.Settings.TOTPSecret, settings.Settings.TOTPCode = *settings.TOTPSecret, *settings.TOTPCode
		}
		var added []host.ResourceAddition
		if settings.DropID != "" {
			added, err = c.saveDrop(r, settings.DropID, settings.Settings)
		} else {
			added, err = c.engine.ApplyWithAdditions(settings.Settings)
		}
		if err == nil && len(added) != 0 {
			respond(w, 200, map[string]any{"ok": true, "added": added})
			return
		}
	case "start":
		err = c.engine.Start()
		notifyShareStart(err == nil)
	case "stop":
		err = c.engine.Stop()
	case "stop-now":
		err = c.engine.StopNow()
	case "reveal":
		var input struct {
			ID string `json:"id"`
		}
		if !parseBody(w, r, &input) {
			return
		}
		var folder string
		folder, err = sharedFolder(c.engine.State(), input.ID)
		if err == nil {
			err = revealDirectory(folder)
		}
	case "cancel":
		var input struct {
			ID string `json:"id"`
		}
		if !parseBody(w, r, &input) {
			return
		}
		err = c.engine.Cancel(input.ID)
	case "autostart", "context-menu":
		var input struct {
			Enabled bool `json:"enabled"`
		}
		if !parseBody(w, r, &input) {
			return
		}
		if path == "context-menu" {
			err = contextMenu(input.Enabled)
		} else {
			err = autostart(input.Enabled)
		}
	case "pick":
		var input struct {
			Type   string `json:"type"`
			DropID dropID `json:"dropId"`
		}
		if !parseBody(w, r, &input) {
			return
		}
		if input.DropID != "" {
			var path string
			if input.Type == "directory" && c.engine != nil {
				path = c.pickDrop(r, input.DropID)
			}
			respond(w, 200, map[string]string{"path": path})
			return
		}
		if input.Type != "file" && input.Type != "directory" {
			reject(w, 400, "请选择文件或文件夹。")
			return
		}
		select {
		case c.picking <- struct{}{}:
			defer func() { <-c.picking }()
		default:
			reject(w, 409, "请先关闭已打开的选择窗口。")
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
		defer cancel()
		var selected string
		selected, err = pickNative(ctx, input.Type)
		if err == nil {
			// JSON would replace invalid bytes and an HTML input would drop
			// newlines. Never offer that altered path for confirmation.
			if !fsutil.ValidResourcePathText(selected) {
				reject(w, 400, "无法使用这个路径，请重命名后再选择。")
				return
			}
			respond(w, 200, map[string]string{"path": selected})
			return
		}
		err = errors.New("无法打开选择窗口，请直接输入完整路径。")
	case "link":
		var input struct {
			ManagementID string     `json:"managementId"`
			ID           string     `json:"id"`
			Kind         string     `json:"kind"`
			Expected     config.Dir `json:"expected"`
			TTLMinutes   int        `json:"ttlMinutes"`
			MaxUses      int        `json:"maxUses"`
		}
		if !parseBody(w, r, &input) {
			return
		}
		if input.ID == "" || input.ID != input.Expected.ID {
			reject(w, 409, "请重新选择要共享的内容。")
			return
		}
		var link string
		link, err = c.engine.LinkSelectedWithLimits(input.Expected, input.Kind, input.TTLMinutes, input.MaxUses, input.ManagementID)
		if err == nil {
			respond(w, 200, map[string]string{"path": link})
			return
		}
	case "quit":
		// Do not acknowledge exit or tear down the control plane while a
		// pending upload may still need the operator's cancellation.
		defer c.quit()
		if c.engine != nil {
			err = c.engine.Close()
		}
	default:
		reject(w, 404, "没有此操作。")
		return
	}
	if err != nil {
		reject(w, 409, err.Error())
		return
	}
	respond(w, 200, map[string]bool{"ok": true})
}
