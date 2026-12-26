package host

import (
	"bytes"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"filetrans-backend/internal/config"
)

func linkHostTestDirectory(t *testing.T, target, alias string) {
	t.Helper()
	if err := os.Symlink(target, alias); err != nil {
		if runtime.GOOS == "windows" {
			t.Skipf("directory symlinks unavailable: %v", err)
		}
		t.Fatal(err)
	}
}

func TestHostRunningResourceRebind(t *testing.T) {
	for _, mode := range []string{quick, service} {
		t.Run(mode, func(t *testing.T) {
			root := t.TempDir()
			c := testDesk(t, filepath.Join(root, "desk"))
			in, err := c.Profile(mode)
			if err != nil {
				t.Fatal(err)
			}
			in.AutoHost, in.Host, in.Port = false, "127.0.0.1", localDeskSettings(t, c).Port
			login, credentials := "/api/auth/visit", "{}"
			if mode == service {
				in.Password, in.RemoteAdmin = "1234", true
				login, credentials = "/api/auth/admin-login", `{"username":"admin","password":"1234"}`
			}
			selected, replacement := filepath.Join(root, "selected"), filepath.Join(root, "replacement")
			for _, dir := range []string{selected, replacement} {
				if err := os.Mkdir(dir, 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(dir, "note.txt"), []byte(filepath.Base(dir)), 0600); err != nil {
					t.Fatal(err)
				}
			}
			in.Resources = append(in.Resources,
				config.Dir{ID: "folder", Type: config.ResourceDirectory, Path: selected, AllowDownload: true, AllowUpload: true},
				config.Dir{ID: "note", Type: config.ResourceFile, Path: filepath.Join(selected, "note.txt"), AllowDownload: true})
			if err := c.Save(in); err != nil {
				t.Fatal(err)
			}
			if err := c.Start(); err != nil {
				t.Fatal(err)
			}
			check := deskRequests(t, c)
			check(login, credentials, 200)
			const list = "/api/files/list?dirId=folder"
			if !strings.Contains(check(list, "", 200), "note.txt") {
				t.Fatal("original selection unavailable")
			}
			const download = "/api/files/download?dirId=folder&path=note.txt"
			const single = "/api/files/download?dirId=note"
			if check(download, "", 200) != "selected" || check(single, "", 200) != "selected" {
				t.Fatal("original download unavailable")
			}
			share := func(id, kind string) string {
				t.Helper()
				link, err := c.Link(id, kind)
				if err != nil {
					t.Fatal(err)
				}
				return "/t/" + strings.TrimPrefix(link, "/share/")
			}
			down, up := share("note", "download"), share("folder", "upload")
			const uploadBody = `{"dirId":"folder","path":"nested","fileName":"denied.txt","fileSize":1}`
			const downloadBody = `{"dirId":"folder","path":"note.txt"}`
			type ticket struct{ URL, Lease, RawUploadURL, UploadURL string }
			issue := func(path, body string) ticket {
				t.Helper()
				var result ticket
				if err := json.Unmarshal([]byte(check(path, body, 200)), &result); err != nil {
					t.Fatal(err)
				}
				return result
			}
			downloads := []ticket{issue("/api/files/download-lease", downloadBody), issue(down+"/download-lease", "{}")}
			uploads := []ticket{issue("/api/files/upload-lease", uploadBody), issue(up+"/upload-lease", uploadBody)}
			origin := c.State().Addresses[0]
			upload := func(lease ticket, path, payload string, status int) {
				t.Helper()
				req, err := http.NewRequest("POST", origin+path, strings.NewReader(payload))
				if err != nil {
					t.Fatal(err)
				}
				req.Close = true
				req.Header.Set("Authorization", "Bearer "+lease.Lease)
				req.Header.Set("Origin", origin)
				resp, err := (&http.Client{Timeout: 5 * time.Second}).Do(req)
				if err != nil {
					t.Fatal(err)
				}
				defer resp.Body.Close()
				if resp.StatusCode != status {
					t.Fatalf("expected upload status %d; got %d", status, resp.StatusCode)
				}
			}
			empty := issue("/api/files/upload-lease", `{"dirId":"folder","fileName":"empty.txt","fileSize":0}`)
			upload(empty, empty.RawUploadURL, "", 200)
			if fi, err := os.Stat(filepath.Join(selected, "empty.txt")); err != nil || fi.Size() != 0 {
				t.Fatalf("empty upload: %v", err)
			}
			if err := os.Rename(selected, selected+"-original"); err != nil {
				t.Fatal(err)
			}
			// Missing managed roots must not be lazily recreated, including by
			// an old link or lease whose path fingerprint has not changed.
			check("/api/files/upload-lease", uploadBody, 403)
			check(up+"/upload-lease", uploadBody, 403)
			upload(uploads[0], uploads[0].RawUploadURL, "x", 403)
			if _, err := os.Lstat(selected); !os.IsNotExist(err) {
				t.Fatalf("missing selection was recreated: %v", err)
			}
			linkHostTestDirectory(t, replacement, selected)
			check(list, "", 403)
			edit := c.State().Settings
			edit.Resources = append(edit.Resources, config.Dir{Type: config.ResourceDirectory, Path: t.TempDir(), AllowUpload: true})
			if err := c.Apply(edit); err == nil || !c.State().Running {
				t.Fatal("drifted selection was rebound or stopped")
			}
			check("/api/files/list?dirId=note", "", 403)
			check(download, "", 403)
			check(single, "", 403)
			check("/api/files/download-lease", downloadBody, 403)
			check("/api/files/download-lease", `{"dirId":"note"}`, 403)
			check("/api/files/upload-lease", uploadBody, 403)
			for _, lease := range downloads {
				check(lease.URL, "", 403)
			}
			for _, lease := range uploads {
				upload(lease, lease.RawUploadURL, "x", 403)
			}
			upload(uploads[0], uploads[0].UploadURL, "x", 403)
			if got := check("/api/dirs", "", 200); strings.Contains(got, `"id":"folder"`) || strings.Contains(got, `"id":"note"`) || !strings.Contains(got, `"id":"inbox"`) {
				t.Fatalf("wrong visible resources: %s", got)
			}
			if _, err := c.Link("folder", "upload"); err == nil {
				t.Fatal("issued host upload link")
			}
			if _, err := c.Link("note", "download"); err == nil {
				t.Fatal("issued host download link")
			}
			if mode == service {
				check("/api/tokens", `{"type":"download","dirId":"note"}`, 403)
				check("/api/tokens", `{"type":"upload","dirId":"folder"}`, 403)
			}
			for _, link := range []string{up, down} {
				if !strings.Contains(check(link+"/info", "", 200), `"valid":false`) {
					t.Fatal("link still available")
				}
			}
			check(up+"/upload-lease", uploadBody, 403)
			check(down+"/download-lease", "{}", 403)
			if files, err := os.ReadDir(replacement); err != nil || len(files) != 1 || files[0].Name() != "note.txt" {
				t.Fatalf("unexpected write in replacement directory: %v %v", files, err)
			}
			stop(t, c)
			if err := c.Start(); err == nil || c.State().Running {
				t.Fatal("restart followed a changed selection")
			}
			if err := c.Close(); err != nil {
				t.Fatal(err)
			}
			c = testDesk(t, filepath.Join(root, "desk"))
			if err := c.Start(); err == nil || c.State().Running {
				t.Fatal("reopened host followed a changed selection")
			}
		})
	}
}

func TestHostSavedPathRebind(t *testing.T) {
	for _, scenario := range []string{"stopped", "running-add", "resume", "legacy", "accounts"} {
		t.Run(scenario, func(t *testing.T) {
			root := t.TempDir()
			app := filepath.Join(root, "app")
			var c *Controller
			if scenario == "legacy" {
				c = newHost(t, app)
			} else {
				c = testDesk(t, app)
			}
			in := localDeskSettings(t, c)
			if scenario == "accounts" {
				account, err := c.Profile(service)
				if err != nil {
					t.Fatal(err)
				}
				account.Host, account.AutoHost, account.Port, account.Password = in.Host, false, in.Port, "1234"
				in = account
			}
			selected := filepath.Join(root, "selected")
			if err := os.Mkdir(selected, 0700); err != nil {
				t.Fatal(err)
			}
			in.Resources = append(in.Resources, config.Dir{Type: config.ResourceDirectory, Path: selected, AllowDownload: true})
			if err := c.Save(in); err != nil {
				t.Fatal(err)
			}
			if scenario == "resume" {
				in = c.State().Settings
				in.Resources[1].Disabled = true
				if err := c.Save(in); err != nil {
					t.Fatal(err)
				}
			}
			if scenario == "running-add" || scenario == "resume" {
				if err := c.Start(); err != nil {
					t.Fatal(err)
				}
			}
			before := c.State()
			file := c.profilePath()
			if scenario == "accounts" {
				file = filepath.Join(c.private, "settings.yaml")
			}
			original, err := os.ReadFile(file)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.Rename(selected, selected+"-original"); err != nil {
				t.Fatal(err)
			}
			linkHostTestDirectory(t, t.TempDir(), selected)
			edit := c.State().Settings
			switch scenario {
			case "running-add":
				edit.Resources = append(edit.Resources, config.Dir{Type: config.ResourceDirectory, Path: t.TempDir(), AllowUpload: true})
			case "resume":
				edit.Resources[1].Disabled = false
			default:
				edit.Resources[0].Name = "renamed inbox"
			}
			if before.Running {
				err = c.Apply(edit)
			} else {
				err = c.Save(edit)
			}
			if err == nil {
				t.Errorf("saved a new target for an unchanged selection: %s", c.State().Settings.Resources[1].Path)
			}
			after := c.State()
			if after.ManagementID != before.ManagementID || after.Running != before.Running || after.Stopping || !slices.EqualFunc(before.Settings.Resources, after.Settings.Resources, config.SameDir) {
				t.Error("rejected edit changed the runtime or saved selection")
			}
			if got, err := os.ReadFile(file); err != nil || !bytes.Equal(original, got) {
				t.Errorf("profile changed on disk: %v", err)
			}
		})
	}
}

func TestHostExplicitPathSelection(t *testing.T) {
	c := testDesk(t, t.TempDir())
	in := localDeskSettings(t, c)
	for i := 0; i < 2; i++ {
		target := t.TempDir()
		alias := filepath.Join(t.TempDir(), "alias")
		linkHostTestDirectory(t, target, alias)
		if i == 0 {
			in.Resources = append(in.Resources, config.Dir{Type: config.ResourceDirectory, AllowDownload: true})
		}
		in.Resources[1].Path = alias
		if err := c.Save(in); err != nil {
			t.Fatal(err)
		}
		in = c.State().Settings
		real, err := filepath.EvalSymlinks(target)
		if err != nil || in.Resources[1].ID == "" || in.Resources[1].Path != real {
			t.Fatalf("new selection was not canonicalized: %+v %v", in.Resources[1], err)
		}
	}
	root := filepath.VolumeName(in.Resources[1].Path) + string(filepath.Separator)
	in.Resources = append(in.Resources, config.Dir{Type: config.ResourceDirectory, Path: root, AllowDownload: true})
	if err := c.Save(in); err == nil {
		t.Fatal("allowed a protected system root")
	}
}
