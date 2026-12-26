package host

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"filetrans-backend/internal/config"
)

func TestVisitorLiveResources(t *testing.T) {
	for _, access := range []string{"open", "password"} {
		t.Run(access, func(t *testing.T) {
			root := t.TempDir()
			c := testDesk(t, root)
			in := localDeskSettings(t, c)
			in.VisitorChat = true
			login := "{}"
			if access == "password" {
				in.Access, in.AccessPassword = access, "1234"
				login = `{"password":"1234"}`
			}
			in.Resources = append(in.Resources, config.Dir{ID: "later", Type: config.ResourceDirectory, Name: "later", Path: t.TempDir(), AllowUpload: true})
			if err := c.Save(in); err != nil {
				t.Fatal(err)
			}
			in = c.State().Settings
			in.Resources[1].Disabled = true
			if err := c.Save(in); err != nil {
				t.Fatal(err)
			}
			if err := c.Start(); err != nil {
				t.Fatal(err)
			}
			before := c.State()
			check := deskRequests(t, c)
			check("/api/auth/visit", login, 200)
			if got := check("/api/dirs", "", 200); strings.Contains(got, "later") || !strings.Contains(got, "inbox") {
				t.Fatalf("unexpected initial list: %s", got)
			}
			if err := c.DeskSend(before.ManagementID, "keep this message"); err != nil {
				t.Fatal(err)
			}
			link, err := c.Link("inbox", "upload")
			if err != nil {
				t.Fatal(err)
			}
			info := "/t/" + strings.TrimPrefix(link, "/share/") + "/info"
			if !strings.Contains(check(info, "", 200), `"valid":true`) {
				t.Fatal("missing original capability")
			}
			edit := c.State().Settings
			edit.Resources = append(edit.Resources, config.Dir{Type: config.ResourceFile, Path: c.profilePath(), AllowDownload: true})
			if err := c.Apply(edit); err == nil || c.State().Settings.Revision != before.Settings.Revision {
				t.Fatal("protected host data accepted by live edit")
			}
			file := filepath.Join(t.TempDir(), "new.txt")
			if err := os.WriteFile(file, []byte("new"), 0600); err != nil {
				t.Fatal(err)
			}
			edit.Resources[2].Path = file
			if err := c.Apply(edit); err != nil {
				t.Fatal(err)
			}
			added := c.State()
			if added.ManagementID != before.ManagementID || added.Settings.Revision == before.Settings.Revision || !strings.Contains(check("/api/dirs", "", 200), "new.txt") {
				t.Fatal("add did not update the original visitor session")
			}
			if err := c.Apply(before.Settings); !errors.Is(err, errSettingsChanged) {
				t.Fatal("stale draft replaced a live addition")
			}
			edit = added.Settings
			edit.Resources[0].Name = "renamed"
			edit.Resources[2].Disabled = false
			edit.Resources[0], edit.Resources[2] = edit.Resources[2], edit.Resources[0]
			if err := c.Apply(edit); err != nil {
				t.Fatal(err)
			}
			after := c.State()
			if !after.Running || after.ManagementID != before.ManagementID || after.Settings.Revision == added.Settings.Revision || after.Settings.Resources[0].ID != "later" {
				t.Fatal("resume or reorder replaced the visitor service")
			}
			if got := check("/api/dirs", "", 200); !strings.Contains(got, "later") || !strings.Contains(got, "renamed") {
				t.Fatalf("stale runtime resources: %s", got)
			}
			if !strings.Contains(check(info, "", 200), `"valid":true`) {
				t.Fatal("unrelated link invalidated")
			}
			if msgs, err := c.DeskMessages(before.ManagementID); err != nil || len(msgs) != 1 || msgs[0].Body != "keep this message" {
				t.Fatalf("visitor chat lost: %v %v", msgs, err)
			}
			if err := c.Close(); err != nil {
				t.Fatal(err)
			}
			c = testDesk(t, root)
			if saved := c.State().Settings; !slices.EqualFunc(saved.Resources, after.Settings.Resources, config.SameDir) || saved.Access != access || !saved.VisitorChat {
				t.Fatal("live edits not persisted")
			}
			if err := c.Start(); err != nil {
				t.Fatal(err)
			}
			check = deskRequests(t, c)
			if access == "password" {
				check("/api/auth/visit", "{}", 401)
			}
			check("/api/auth/visit", login, 200)
		})
	}
}

func TestVisitorLiveDuringUpload(t *testing.T) {
	c := testDesk(t, t.TempDir())
	in := localDeskSettings(t, c)
	in.Access, in.AccessPassword = "password", "1234"
	if err := c.Save(in); err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	s := c.State()
	check := deskRequests(t, c)
	check("/api/auth/visit", `{"password":"1234"}`, 200)
	link, err := c.Link("inbox", "upload")
	if err != nil {
		t.Fatal(err)
	}
	lease := request(t, c, "POST", "/t/"+strings.TrimPrefix(link, "/share/")+"/upload-lease", `{"fileName":"live.bin","fileSize":1048576}`, 200)
	var upload struct{ Lease, RawUploadURL string }
	if err := json.Unmarshal([]byte(lease), &upload); err != nil {
		t.Fatal(err)
	}
	addr := strings.TrimPrefix(s.Addresses[0], "http://")
	conn := dialDrain(t, addr)
	const sent = 64 << 10
	if _, err := fmt.Fprintf(conn, "POST %s HTTP/1.1\r\nHost: %s\r\nAuthorization: Bearer %s\r\nContent-Length: 1048576\r\n\r\n%s", upload.RawUploadURL, addr, upload.Lease, strings.Repeat("x", sent)); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for c.State().Active == 0 {
		if time.Now().After(deadline) {
			t.Fatal("upload not admitted")
		}
		time.Sleep(5 * time.Millisecond)
	}
	edit := s.Settings
	edit.Resources = append(edit.Resources, config.Dir{Type: config.ResourceDirectory, Name: "another", Path: t.TempDir(), AllowUpload: true})
	if err := c.Apply(edit); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(check("/api/dirs", "", 200), "another") {
		t.Fatal("live addition not visible during upload")
	}
	for _, change := range []func(*Settings){
		func(in *Settings) { in.AccessPassword = "5678" },
		func(in *Settings) { in.VisitorChat = true },
		func(in *Settings) { in.UploadMaxFileMB-- },
		func(in *Settings) { in.Port = localDeskSettings(t, c).Port },
		func(in *Settings) { in.Resources[0].AllowDownload = true },
		func(in *Settings) { in.Resources[0].Disabled = true },
	} {
		edit := c.State().Settings
		change(&edit)
		if err := c.Apply(edit); err == nil || c.State().ManagementID != s.ManagementID || c.State().Active != 1 {
			t.Fatal("policy or permission change bypassed busy protection")
		}
	}
	if _, err := conn.Write([]byte(strings.Repeat("x", (1<<20)-sent))); err != nil {
		t.Fatal(err)
	}
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if fi, err := os.Stat(filepath.Join(s.Inbox, "live.bin")); resp.StatusCode != 200 || err != nil || fi.Size() != 1<<20 {
		t.Fatalf("upload did not complete: %s, %v", resp.Status, err)
	}
}

func TestVisitorLiveSaveFailure(t *testing.T) {
	c := testDesk(t, t.TempDir())
	if err := c.Save(localDeskSettings(t, c)); err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	before := c.State().Settings
	r := c.run
	// Force the atomic rename to fail without changing filesystem permissions.
	path := c.profilePath()
	if err := os.Rename(path, path+".old"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	edit := c.State().Settings
	edit.Resources[0].Name = "not published"
	if err := c.Apply(edit); err == nil {
		t.Fatal("ignored persistence failure")
	}
	select {
	case <-r.done:
	case <-time.After(4 * time.Second):
		t.Fatal("uncertain profile continued serving")
	}
	if got := c.State(); got.Error == "" || got.Running || !slices.EqualFunc(r.runtime.HostResources(), before.Resources, config.SameDir) || c.Start() == nil {
		t.Fatal("failed save published resources or cleared the error")
	}
}
