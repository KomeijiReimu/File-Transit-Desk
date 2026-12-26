//go:build windows && windows_smoke

package main

import (
	"encoding/json"
	"testing"
	"unsafe"
)

func TestWindowsSmokeDirectoryProbeBoundary(t *testing.T) {
	const control = "http://127.0.0.1:31234/control"
	const refreshed = control + "?reopen=7"
	for _, source := range []string{control, control + "#key=x", refreshed, refreshed + "#anything"} {
		if !isFolderSource(source, refreshed) {
			t.Error("selected control document rejected")
		}
	}
	for _, source := range []string{"", "about:blank", "http://127.0.0.1:31235/control", "http://localhost:31234/control",
		control + "/api/state", control + "/", control + "?reopen=8", refreshed + "&other=1", control + "?anything"} {
		if isFolderSource(source, refreshed) {
			t.Error("unselected source accepted")
		}
	}
	if isFolderSource(refreshed, control) || isFolderSource(control, "") {
		t.Error("unselected document accepted")
	}
	for _, probe := range []string{"directory-file", "directory-handle"} {
		if smokeProbeName(`"ftd-test:`+probe+`"`) != probe {
			t.Fatal("valid probe rejected")
		}
	}
	for _, raw := range []string{`"C:\\fixture"`, `"ftd-test:directory-file\u0000extra"`, `"ftd-test:directory-handle "`,
		`["ftd-test:directory-file"]`, `{"probe":"directory-file"}`, `null`, `ftd-test:directory-file`} {
		if smokeProbeName(raw) != "" {
			t.Error("untrusted probe accepted")
		}
	}
	data, err := json.Marshal(directoryProbeReply{Probe: "directory-file", Stage: "count"})
	if err != nil || string(data) != `{"probe":"directory-file","stage":"count"}` {
		t.Fatal("failure response must omit path")
	}
}

func TestWindowsSmokeDirectoryProbeABI(t *testing.T) {
	registerWebMessage()
	var view smokeViewVtbl
	for _, slot := range []struct{ offset, index uintptr }{
		{unsafe.Offsetof(view.postJSON), 32}, {unsafe.Offsetof(smokeHandleVtbl{}.getKind), 3}, {unsafe.Offsetof(smokeHandleVtbl{}.getPath), 4},
	} {
		if slot.offset != slot.index*unsafe.Sizeof(uintptr(0)) {
			t.Fatalf("wrong WebView2 slot %d at byte %d", slot.index, slot.offset)
		}
	}
}
