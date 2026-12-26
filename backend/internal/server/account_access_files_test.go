package server

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/security"
	"filetrans-backend/internal/store"
)

func accountFilesRuntime(t *testing.T) (*Runtime, config.Dir) {
	t.Helper()
	s, app, st, root, _ := newTransferGateTestServer(t)
	if err := os.WriteFile(filepath.Join(root, "private.txt"), []byte("private"), 0600); err != nil {
		t.Fatal(err)
	}
	expires := time.Now().Add(time.Hour)
	cfg := s.cfg()
	for _, name := range []string{"member", "other"} {
		u, err := st.CreateAccount(name, name, cfg.Auth.Admin.PasswordHash, "active")
		if err != nil {
			t.Fatal(err)
		}
		if err := st.CreateAccountSession(name, expires, expires, u); err != nil {
			t.Fatal(err)
		}
		if name == "member" {
			cfg.Storage.Dirs[0].AccountAccess = &config.AccountAccess{Mode: "selected", Members: []string{u.AccessKey}}
		}
	}
	for _, role := range []string{"admin", "user"} {
		if err := st.CreateSession(role, expires, role, ""); err != nil {
			t.Fatal(err)
		}
	}
	dir, _ := cfg.Dir("default")
	return &Runtime{server: s, App: app, store: st}, dir
}

func TestAccountAccessFileRoutes(t *testing.T) {
	rt, dir := accountFilesRuntime(t)
	body, contentType := multipartUploadBody(t, "direct.txt", []byte("direct"))
	multipart := func(r *http.Request) { r.Header.Set("Content-Type", contentType) }
	const download = `{"dirId":"default","path":"private.txt"}`
	const upload = `{"dirId":"default","fileName":"posted.txt","fileSize":1}`
	for _, sid := range []string{"other", "user"} {
		cookie := &http.Cookie{Name: "sid", Value: sid}
		visitorRequest(t, rt, "GET", "/api/files/list?dirId=default", "", cookie, 404)
		visitorRequest(t, rt, "GET", "/api/files/download?dirId=default&path=private.txt", "", cookie, 404)
		visitorRequest(t, rt, "POST", "/api/files/download-lease", download, cookie, 404)
		visitorRequest(t, rt, "POST", "/api/files/upload-lease", upload, cookie, 404)
		visitorRequest(t, rt, "POST", "/api/files/upload?dirId=default", body.String(), cookie, 404, multipart)
		visitorRequest(t, rt, "POST", "/api/files/upload", body.String(), cookie, 404, multipart)
	}
	if _, err := os.Stat(filepath.Join(dir.Path, "direct.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unauthorized multipart publication: %v", err)
	}
	for _, sid := range []string{"member", "admin"} {
		cookie := &http.Cookie{Name: "sid", Value: sid}
		_, listing := visitorRequest(t, rt, "GET", "/api/files/list?dirId=default", "", cookie, 200)
		if !strings.Contains(listing, "private.txt") || strings.Contains(listing, dir.AccountAccess.Members[0]) {
			t.Fatal("unexpected file listing")
		}
		_, data := visitorRequest(t, rt, "GET", "/api/files/download?dirId=default&path=private.txt", "", cookie, 200)
		if data != "private" {
			t.Fatalf("downloaded %q", data)
		}
		_, raw := visitorRequest(t, rt, "POST", "/api/files/download-lease", download, cookie, 200)
		var lease downloadLeaseResponse
		if err := json.Unmarshal([]byte(raw), &lease); err != nil {
			t.Fatal(err)
		}
		visitorRequest(t, rt, "GET", lease.URL, "", nil, 200)
	}
	visitorRequest(t, rt, "POST", "/api/files/upload", body.String(), &http.Cookie{Name: "sid", Value: "member"}, 200, multipart)
	if data, err := os.ReadFile(filepath.Join(dir.Path, "direct.txt")); err != nil || string(data) != "direct" {
		t.Fatalf("member multipart: %q, %v", data, err)
	}
}

func TestAccountAccessUploadOnly(t *testing.T) {
	rt, dir := accountFilesRuntime(t)
	rt.server.cfg().Storage.Dirs[0].AllowDownload = false
	member := &http.Cookie{Name: "sid", Value: "member"}
	_, raw := visitorRequest(t, rt, "GET", "/api/files/list?dirId=default", "", member, 200)
	var listing fileListResponse
	if json.Unmarshal([]byte(raw), &listing) != nil || !listing.CanUpload || listing.CanDownload || listing.ScannedEntries != 0 || listing.Entries == nil || len(listing.Entries) != 0 {
		t.Fatal(raw)
	}
	visitorRequest(t, rt, "GET", "/api/files/list?dirId=default&path=sub", "", member, 403)
	_, raw = visitorRequest(t, rt, "GET", "/api/files/list?dirId=default", "", &http.Cookie{Name: "sid", Value: "admin"}, 200)
	if !strings.Contains(raw, "private.txt") {
		t.Fatal("admin cannot inspect drop box")
	}
	_, raw = visitorRequest(t, rt, "POST", "/api/files/upload-lease", `{"dirId":"default","path":"sub","fileName":"posted.txt","fileSize":1}`, member, 200)
	var lease uploadLeaseResponse
	if err := json.Unmarshal([]byte(raw), &lease); err != nil {
		t.Fatal(err)
	}
	visitorRequest(t, rt, "POST", lease.RawUploadURL, "x", nil, 200, func(r *http.Request) {
		r.Header.Set("Authorization", "Bearer "+lease.Lease)
	})
	if data, err := os.ReadFile(filepath.Join(dir.Path, "sub", "posted.txt")); err != nil || string(data) != "x" {
		t.Fatalf("member subdirectory upload: %q, %v", data, err)
	}
}

func TestAccountAccessDisallowsPublicCredentials(t *testing.T) {
	rt, dir := accountFilesRuntime(t)
	admin := &http.Cookie{Name: "sid", Value: "admin"}
	visitorRequest(t, rt, "POST", "/api/tokens", `{"dirId":"default","type":"upload"}`, admin, 403)
	visitorRequest(t, rt, "POST", "/api/tokens", `{"dirId":"default","type":"download","path":"private.txt"}`, admin, 403)
	if link, err := rt.HostLinkWithLimits(dir, "upload", 1, 1); err == nil || link != "" {
		t.Fatal("created a restricted host link")
	}
	// Even credentials with the current fingerprint cannot confer public access.
	fp := resourceAuthorizationFingerprint(dir)
	expires := time.Now().Add(time.Hour)
	for _, kind := range []string{"upload", "download"} {
		token := store.Token{Hash: security.HashToken(kind), Type: kind, DirID: dir.ID, ResourceFingerprint: fp, ExpiresAt: sqlNullTime(expires)}
		if kind == "download" {
			token.Path = "private.txt"
		}
		if err := rt.store.CreateToken(&token); err != nil {
			t.Fatal(err)
		}
		prefix := "/t/" + kind + "/"
		_, raw := visitorRequest(t, rt, "GET", prefix+"info", "", nil, 200)
		if !strings.Contains(raw, `"valid":false`) || strings.Contains(raw, "private.txt") {
			t.Fatal(raw)
		}
		visitorRequest(t, rt, "GET", prefix+kind, "", nil, 403)
		visitorRequest(t, rt, "POST", prefix+kind+"-lease", `{"fileName":"new.txt","fileSize":1}`, nil, 403)
		id := sql.NullInt64{Int64: token.ID, Valid: true}
		if kind == "download" {
			lease := store.DownloadLease{Hash: security.HashToken("dl"), Source: "public_token", TokenID: id, DirID: dir.ID, Path: token.Path, ResourceFingerprint: fp, FileSHA256: sql.NullString{Valid: true}, ExpiresAt: expires}
			if err := rt.store.CreateDownloadLease(&lease); err != nil {
				t.Fatal(err)
			}
			visitorRequest(t, rt, "GET", "/t/download-by-lease?lease=dl", "", nil, 403)
		} else {
			lease := store.UploadLease{Hash: security.HashToken("ul"), Source: "public_token", TokenID: id, DirID: dir.ID, FileName: "new.txt", FileSize: 1, ResourceFingerprint: fp, ExpiresAt: expires}
			if err := rt.store.CreateUploadLease(&lease); err != nil {
				t.Fatal(err)
			}
			visitorRequest(t, rt, "POST", prefix+kind, "x", nil, 403)
			visitorRequest(t, rt, "POST", "/t/upload-raw-by-lease", "x", nil, 403, func(r *http.Request) {
				r.Header.Set("Authorization", "Bearer ul")
			})
		}
	}
}

func TestAccountAccessChangeDuringIssue(t *testing.T) {
	for _, kind := range []string{"host-link", "download", "upload", "public-download"} {
		t.Run(kind, func(t *testing.T) {
			rt, restricted := accountFilesRuntime(t)
			s := rt.server
			dir := restricted
			dir.AccountAccess = nil
			if kind == "host-link" {
				dir.Type, dir.AllowUpload = config.ResourceFile, false
				dir.Path = filepath.Join(dir.Path, "private.txt")
			}
			s.cfg().SetResources([]config.Dir{dir})
			// Run the writer between the initial permission check and insertion.
			// It must be able to publish while the issuer is still checking files.
			changed := false
			restrict := func() {
				if !s.configWriteMu.TryLock() {
					t.Error("configuration writer blocked during filesystem work")
					return
				}
				defer s.configWriteMu.Unlock()
				next := s.cfg().Clone()
				updated := dir
				updated.AccountAccess = restricted.AccountAccess
				next.SetResources([]config.Dir{updated})
				if err := s.revokeResourceAuthorizations([]string{dir.ID}); err != nil {
					t.Error(err)
					return
				}
				s.replaceConfig(next)
				changed = true
			}
			cookie := &http.Cookie{Name: "sid", Value: "other"}
			switch kind {
			case "host-link":
				s.beforeResourceFileOpen = restrict
				if link, err := rt.HostLinkWithLimits(dir, "download", 1, 1); err == nil || link != "" {
					t.Fatal("issued a link after restriction")
				}
				if tokens, err := rt.store.Tokens(); err != nil || len(tokens) != 0 {
					t.Fatalf("unexpected tokens: %d, %v", len(tokens), err)
				}
			case "download":
				s.beforeDownloadFinalValidation = restrict
				visitorRequest(t, rt, "POST", "/api/files/download-lease", `{"dirId":"default","path":"private.txt"}`, cookie, 403)
			case "upload":
				s.availableDiskSpace = func(string) (uint64, uint64, error) {
					restrict()
					return 1 << 40, 1 << 40, nil
				}
				visitorRequest(t, rt, "POST", "/api/files/upload-lease", `{"dirId":"default","fileName":"posted.txt","fileSize":1}`, cookie, 403)
			case "public-download":
				_, raw := visitorRequest(t, rt, "POST", "/api/tokens", `{"dirId":"default","type":"download","path":"private.txt"}`, &http.Cookie{Name: "sid", Value: "admin"}, 200)
				var link struct{ Token string }
				if err := json.Unmarshal([]byte(raw), &link); err != nil {
					t.Fatal(err)
				}
				s.beforeDownloadFinalValidation = restrict
				visitorRequest(t, rt, "POST", "/t/"+link.Token+"/download-lease", "", nil, 403)
			}
			if !changed {
				t.Fatal("did not exercise interleaved publication")
			}
			var leases int
			if err := rt.store.DB.QueryRow(`SELECT (SELECT COUNT(*) FROM download_leases) + (SELECT COUNT(*) FROM upload_leases)`).Scan(&leases); err != nil || leases != 0 {
				t.Fatalf("unexpected leases after restriction: %d, %v", leases, err)
			}
		})
	}
}
