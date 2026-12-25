package main

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestControlNativePickerPreservesPath(t *testing.T) {
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "zenity"), []byte("#!/bin/sh\nprintf '%s\\n' \"$RESULT\"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)
	c := &control{picking: make(chan struct{}, 1)}
	for _, tt := range []struct {
		path string
		code int
	}{
		{"/share/report ", 400}, {"/share/a\rb", 400}, {"/share/report\n", 400},
		{"/share/\xff", 400}, {"/share/我的 报告", 200}, {"", 200},
	} {
		t.Setenv("RESULT", tt.path)
		req := httptest.NewRequest("POST", "/control/api/pick", strings.NewReader(`{"type":"file"}`))
		w := httptest.NewRecorder()
		c.change(w, req, "pick")
		var out map[string]string
		if w.Code != tt.code || json.Unmarshal(w.Body.Bytes(), &out) != nil {
			t.Fatalf("%q: %d %s", tt.path, w.Code, w.Body)
		}
		if got, ok := out["path"]; ok != (tt.code == 200) || ok && got != tt.path {
			t.Errorf("%q: picker returned %v", tt.path, out)
		}
	}
}
