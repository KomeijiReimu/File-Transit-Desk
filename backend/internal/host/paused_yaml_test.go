package host

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"filetrans-backend/internal/config"
	"gopkg.in/yaml.v3"
)

func TestDeskRejectsUnrestorablePause(t *testing.T) {
	c := managementHost(t, service)
	root, settings, profile := filepath.Dir(c.private), filepath.Join(c.private, "settings.yaml"), c.profilePath()
	path := filepath.Join(t.TempDir(), "old.txt")
	if err := os.WriteFile(path, []byte("old"), 0600); err != nil {
		t.Fatal(err)
	}
	in := c.State().Settings
	in.Resources = append(in.Resources, config.Dir{ID: "old", Name: "old", Type: config.ResourceFile, Path: path, AllowDownload: true})
	if err := c.Save(in); err != nil {
		t.Fatal(err)
	}
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	read := func(path string) []byte {
		t.Helper()
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	legacy := bytes.ReplaceAll(read(settings), []byte("allow_download: true"), []byte("allow_download: false"))
	if err := os.WriteFile(settings, legacy, 0600); err != nil {
		t.Fatal(err)
	}
	original := read(profile)
	oldFile := func(c *Controller) Settings {
		t.Helper()
		s := c.State()
		if s.Error != "" || s.Settings.Mode != service || len(s.Settings.Resources) != 2 {
			t.Fatalf("cannot load legacy profile: %s", s.Error)
		}
		if d := s.Settings.Resources[1]; d.ID != "old" || d.AllowDownload || d.AllowUpload || d.Disabled {
			t.Fatal("legacy file permissions changed")
		}
		return s.Settings
	}
	c = testDesk(t, root)
	in = oldFile(c)
	in.Resources[1].Disabled = true
	if err := c.Save(in); err == nil {
		t.Fatal("allowed a pause that would invalidate host.yaml")
	}
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(original, read(profile)) || !bytes.Equal(legacy, read(settings)) {
		t.Fatal("rejected pause changed saved data")
	}
	oldFile(testDesk(t, root))
}

func TestDeskPauseYAMLReferenceKeepsServiceOnline(t *testing.T) {
	for _, stage := range []string{"before-start", "while-running"} {
		t.Run(stage, func(t *testing.T) {
			c := managementHost(t, service)
			deskMember(t, c, "alice")
			edit := c.State().Settings
			edit.Resources = nil
			for _, id := range []string{"referenced", "other"} {
				dir := t.TempDir()
				if err := os.WriteFile(filepath.Join(dir, "test.txt"), []byte(id), 0600); err != nil {
					t.Fatal(err)
				}
				edit.Resources = append(edit.Resources, config.Dir{ID: id, Name: id, Path: dir, Type: config.ResourceDirectory, AllowDownload: true})
			}
			if err := c.Save(edit); err != nil {
				t.Fatal(err)
			}
			settings := filepath.Join(c.private, "settings.yaml")
			read := func(path string) []byte {
				t.Helper()
				data, err := os.ReadFile(path)
				if err != nil {
					t.Fatal(err)
				}
				return data
			}
			addReference := func() {
				t.Helper()
				// Same typed settings and revision, different source document.
				raw := strings.Replace(string(read(settings)), "name: referenced", "name: *shared_name", 1)
				if !strings.Contains(raw, "name: *shared_name") {
					t.Fatal("missing resource name in generated YAML")
				}
				if err := os.WriteFile(settings, []byte("shared_name: &shared_name referenced\n"+raw), 0600); err != nil {
					t.Fatal(err)
				}
				cfg, err := config.Load(c.bootstrap())
				if err != nil || cfg.Resources()[0].Name != "referenced" {
					t.Fatalf("cannot load referenced resource name: %v", err)
				}
			}
			if stage == "before-start" {
				if err := c.Close(); err != nil {
					t.Fatal(err)
				}
				addReference()
				c = testDesk(t, filepath.Dir(c.private))
			}
			if err := c.Start(); err != nil {
				t.Fatal(err)
			}
			check := deskRequests(t, c)
			check("/api/auth/account-login", `{"username":"alice","password":"personal-pass"}`, 200)
			checkDownloads := func() {
				t.Helper()
				for _, id := range []string{"referenced", "other"} {
					if check("/api/files/download?dirId="+id+"&path=test.txt", "", 200) != id {
						t.Fatalf("wrong download from %s", id)
					}
				}
			}
			checkDownloads()
			before := c.State()
			if stage == "while-running" {
				addReference()
			}
			files := map[string][]byte{}
			for _, path := range []string{settings, c.profilePath(), c.bootstrap()} {
				files[path] = read(path)
			}
			edit = before.Settings
			edit.Resources[0].Disabled = true
			if err := c.Apply(edit); err == nil || !strings.Contains(err.Error(), "YAML") {
				t.Fatalf("expected YAML reference rejection, got %v", err)
			}
			after := c.State()
			if !after.Running || after.Stopping || after.ManagementID != before.ManagementID || after.Settings.Revision != before.Settings.Revision {
				t.Fatal("pause failure interrupted the running service or changed its configuration")
			}
			checkDownloads()
			for path, original := range files {
				if !bytes.Equal(original, read(path)) {
					t.Fatalf("rejected pause rewrote %s", filepath.Base(path))
				}
			}
		})
	}
}

func TestDeskPausedResourceYAMLRoundTrip(t *testing.T) {
	c := managementHost(t, service)
	root := filepath.Dir(c.private)
	settings := filepath.Join(c.private, "settings.yaml")
	profile := c.profilePath()
	read := func(path string) string {
		t.Helper()
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	reopen := func() {
		t.Helper()
		if err := c.Close(); err != nil {
			t.Fatal(err)
		}
		c = testDesk(t, root)
		if state := c.State(); state.Error != "" || state.Settings.Mode != service {
			t.Fatalf("failed to reopen service: %s", state.Error)
		}
	}
	save := func(in Settings) {
		t.Helper()
		if err := c.Save(in); err != nil {
			t.Fatal(err)
		}
	}
	member := deskMember(t, c, "alice")
	edit := c.State().Settings
	edit.Resources[0].AccountAccess = selectMembers(member.AccessKey)
	save(edit)
	want := c.State().Settings.Resources[0]
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	// Annotate just the selected resource in a real layered settings file.
	var doc yaml.Node
	if err := yaml.Unmarshal([]byte(read(settings)), &doc); err != nil {
		t.Fatal(err)
	}
	field := func(n *yaml.Node, name string) *yaml.Node {
		t.Helper()
		for i := 0; i+1 < len(n.Content); i += 2 {
			if n.Content[i].Value == name {
				return n.Content[i+1]
			}
		}
		t.Fatalf("missing %s", name)
		return nil
	}
	item := field(field(doc.Content[0], "storage"), "dirs").Content[0]
	item.HeadComment = "# keep resource note"
	field(item, "allow_upload").LineComment = "# keep permission note"
	item.Content = append(item.Content, &yaml.Node{Kind: yaml.ScalarNode, Value: "plugin_flag"}, &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!bool", Value: "false"})
	policy := field(item, "account_access")
	policy.Content = append(policy.Content, &yaml.Node{Kind: yaml.ScalarNode, Value: "policy_extension"}, &yaml.Node{Kind: yaml.ScalarNode, Value: "keep", LineComment: "# keep policy note"})
	data, err := yaml.Marshal(&doc)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(settings, append(data, []byte("unrelated_setting: do-not-move\n")...), 0600); err != nil {
		t.Fatal(err)
	}
	c = testDesk(t, root)
	check := func(paused, deleted bool) {
		t.Helper()
		active, dormant := read(settings), read(profile)
		if strings.Contains(dormant, "do-not-move") || !strings.Contains(active, "do-not-move") || strings.Contains(dormant, "password_hash:") {
			t.Fatal("copied configuration outside the selected resource")
		}
		for _, marker := range []string{"plugin_flag: false", "policy_extension: keep", "# keep resource note", "# keep policy note", "# keep permission note"} {
			if strings.Contains(active, marker) != (!paused && !deleted) || strings.Contains(dormant, marker) != (paused && !deleted) {
				t.Fatalf("wrong destination for %q (paused=%t deleted=%t)", marker, paused, deleted)
			}
		}
		if !deleted {
			got := c.State().Settings.Resources
			expected := config.CloneDir(want)
			expected.Disabled = paused
			if len(got) != 1 || !config.SameDir(got[0], expected) {
				t.Fatal("resource identity, permissions or account access changed")
			}
		}
	}
	check(false, false)
	for _, pause := range []bool{true, false, true} {
		edit = c.State().Settings
		edit.Resources[0].Disabled = pause
		save(edit)
		reopen()
		check(pause, false)
		if pause {
			// An unrelated save after reloading host.yaml must retain the item.
			save(c.State().Settings)
			reopen()
			check(true, false)
		}
	}
	edit = c.State().Settings
	edit.Resources = []config.Dir{}
	save(edit)
	reopen()
	check(false, true)
	if len(c.State().Settings.Resources) != 0 {
		t.Fatal("deleted resource reappeared")
	}
	edit = c.State().Settings
	want.AccountAccess = nil
	edit.Resources = []config.Dir{want}
	save(edit)
	reopen()
	check(false, true)
	if got := c.State().Settings.Resources; len(got) != 1 || !config.SameDir(got[0], want) {
		t.Fatal("reused ID inherited the deleted policy")
	}
}
