package main

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"testing"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/host"
)

func TestSaveResourceAdditions(t *testing.T) {
	engine, err := host.NewDesk(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer engine.Close()
	c := &control{engine: engine}
	save := func(in host.Settings, status int) map[string]any {
		t.Helper()
		body, err := json.Marshal(in)
		if err != nil {
			t.Fatal(err)
		}
		w := httptest.NewRecorder()
		c.change(w, httptest.NewRequest("POST", "/control/api/save", bytes.NewReader(body)), "save")
		var result map[string]any
		if w.Code != status || json.Unmarshal(w.Body.Bytes(), &result) != nil {
			t.Fatalf("save: %d %s", w.Code, w.Body.String())
		}
		return result
	}
	in := engine.State().Settings
	in.AutoHost, in.Host = false, "127.0.0.1"
	in.Access, in.AccessPassword = "password", "private-test-password"
	input := t.TempDir() + string(filepath.Separator) + "."
	real, err := filepath.EvalSymlinks(input)
	if err != nil {
		t.Fatal(err)
	}
	in.Resources = append(in.Resources,
		config.Dir{ID: "provided", Type: config.ResourceDirectory, Path: t.TempDir(), AllowUpload: true},
		config.Dir{Type: config.ResourceDirectory, Path: input, AllowUpload: true})
	got := save(in, 200)
	saved := engine.State().Settings
	if len(saved.Resources) != 3 || saved.Resources[2].ID == "" || saved.Resources[2].Path != real {
		t.Fatal("missing canonical addition")
	}
	want := map[string]any{"ok": true, "added": []any{map[string]any{"inputPath": input, "path": real, "id": saved.Resources[2].ID}}}
	if !reflect.DeepEqual(got, want) {
		t.Fatal("save returned unexpected fields or an incorrect addition")
	}
	if got := save(saved, 200); !reflect.DeepEqual(got, map[string]any{"ok": true}) {
		t.Fatal("unchanged save reported additions")
	}
	saved.Resources = append(saved.Resources, config.Dir{Type: config.ResourceDirectory, Path: t.TempDir()})
	if got := save(saved, 409); len(got) != 1 || got["error"] == nil {
		t.Fatal("failed save returned more than an error")
	}
}

func TestResolveSendPath(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "MiXeD.txt")
	if err := os.WriteFile(file, nil, 0600); err != nil {
		t.Fatal(err)
	}
	real, err := filepath.EvalSymlinks(file)
	if err != nil {
		t.Fatal(err)
	}
	alias := filepath.ToSlash(dir) + "/./MiXeD.txt"
	if runtime.GOOS == "windows" {
		alias = filepath.ToSlash(dir) + "/./mixed.TXT"
	}
	if got, err := resolveSendPath(alias); err != nil || got != real {
		t.Fatalf("send %q = %q, %v; want %q", alias, got, err, real)
	}
	for _, path := range []string{"", filepath.Join(dir, "missing")} {
		if got, err := resolveSendPath(path); err != nil || got != path {
			t.Fatalf("changed unavailable or empty path %q: %q, %v", path, got, err)
		}
	}
	if _, err := resolveSendPath(file + "\n"); err == nil {
		t.Fatal("accepted invalid path text")
	}
}
