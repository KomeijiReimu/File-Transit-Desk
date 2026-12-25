package server

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"filetrans-backend/internal/config"
)

func TestResourcePathTextRoundTrip(t *testing.T) {
	root := t.TempDir()
	file := filepath.Join(root, "two words.txt")
	if err := os.WriteFile(file, []byte("ordinary"), 0600); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" {
		names := []string{file + " ", filepath.Join(root, "bad\uFFFD")}
		if runtime.GOOS == "linux" {
			names = append(names, filepath.Join(root, "bad\xff"))
		}
		for _, name := range names {
			if err := os.WriteFile(name, []byte("different"), 0600); err != nil {
				t.Fatal(err)
			}
		}
	}
	app, _ := newResourcePolicyTestApp(t, []config.FilePickerRoot{{ID: "pick", Path: root, AllowSelectFiles: true, AllowSelectDirs: true, FollowSymlinks: true}}, nil, "")
	const resources = "/api/config/resources"
	const picker = "/api/config/file-picker/"
	resource := func(id, path string) string {
		return fmt.Sprintf(`{"id":%q,"type":"file","allowDownload":true,"path":%q}`, id, path)
	}
	resolve := func(path string) string { return fmt.Sprintf(`{"path":%q}`, path) }
	reject := func(t *testing.T, method, endpoint, body string) {
		t.Helper()
		status, payload := requestResourceChange(t, app, method, endpoint, body)
		if status != http.StatusBadRequest || payload["code"] != "resource_path_invalid" {
			t.Fatalf("%s %s body=%q: status=%d payload=%v", method, endpoint, body, status, payload)
		}
	}
	for _, name := range []string{file + " ", " " + file, file + "\n", file + "\uFFFD", file + " /."} {
		reject(t, http.MethodPost, resources, resource("sample", name))
		reject(t, http.MethodPost, picker+"resolve", resolve(name))
	}
	reject(t, http.MethodPost, picker+"resolve", resolve(`"`+file+` "`))
	reject(t, http.MethodPost, picker+"resolve", resolve(` "`+file+`" `))
	reject(t, http.MethodPost, picker+"validate", `{"rootId":"pick","path":"/two words.txt "}`)
	reject(t, http.MethodPost, picker+"validate", `{"rootId":"pick","path":"/bad`+"\xff"+`"}`)
	reject(t, http.MethodGet, picker+"list?rootId=pick&path=/%20", "")
	reject(t, http.MethodGet, picker+"list?rootId=pick&path=/bad%FF", "")
	status, listing := requestResourceChange(t, app, http.MethodGet, picker+"list?rootId=pick", "")
	items, ok := listing["items"].([]any)
	if status != http.StatusOK || !ok || len(items) != 1 || items[0].(map[string]any)["path"] != "/two words.txt" {
		t.Fatalf("ambiguous list items: status=%d payload=%v", status, listing)
	}
	status, resolved := requestResourceChange(t, app, http.MethodPost, picker+"resolve", resolve(`"`+file+`"`))
	if status != http.StatusOK || resolved["filePath"] != "/two words.txt" {
		t.Fatalf("quoted path: status=%d payload=%v", status, resolved)
	}
	if status, got := requestResourceChange(t, app, http.MethodPost, resources, resource("sample", file)); status != http.StatusOK {
		t.Fatalf("ordinary file: status=%d payload=%v", status, got)
	}
	reject(t, http.MethodPut, resources+"/sample", resource("sample", file+" "))

	t.Run("link to ambiguous target", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("trailing space is not a distinct Windows filename")
		}
		link := filepath.Join(root, "alias")
		if err := os.Symlink(file+" ", link); err != nil {
			t.Skipf("symlink unavailable: %v", err)
		}
		reject(t, http.MethodPost, resources, resource("alias", link))
		reject(t, http.MethodPut, resources+"/sample", resource("sample", link))
		reject(t, http.MethodPost, picker+"resolve", resolve(link))
		reject(t, http.MethodPost, picker+"validate", `{"rootId":"pick","path":"/alias"}`)
		reject(t, http.MethodGet, picker+"list?rootId=pick&path=/alias", "")
	})
}
