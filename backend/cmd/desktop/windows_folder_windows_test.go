//go:build windows

package main

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"unsafe"

	"github.com/wailsapp/go-webview2/pkg/combridge"
)

func TestWindowsWebViewFolderABI(t *testing.T) {
	var args webMessage2Vtbl
	for _, slot := range []struct{ offset, index uintptr }{
		{unsafe.Offsetof(webViewVtbl{}.getSource), 4}, {unsafe.Offsetof(webViewVtbl{}.addSourceChanged), 11},
		{unsafe.Offsetof(webViewVtbl{}.addMessageReceived), 34},
		{unsafe.Offsetof(webStartingVtbl{}.getNavigationID), 9}, {unsafe.Offsetof(webCompletedVtbl{}.getNavigationID), 5},
		{unsafe.Offsetof(args.getSource), 3}, {unsafe.Offsetof(args.getJSON), 4}, {unsafe.Offsetof(args.getAdditionalObjects), 6},
		{unsafe.Offsetof(webObjectsVtbl{}.getCount), 3}, {unsafe.Offsetof(webObjectsVtbl{}.getValueAtIndex), 4},
		{unsafe.Offsetof(webFileVtbl{}.getPath), 3},
	} {
		if slot.offset != slot.index*unsafe.Sizeof(uintptr(0)) {
			t.Fatalf("wrong WebView2 slot %d at byte %d", slot.index, slot.offset)
		}
	}
	registerWebMessage()
	registerWebMessage()
	called := false
	h := combridge.New[webMessageReceived](func(sender *webView, args *webMessageArgs) { called = sender == nil && args == nil })
	defer h.Close()
	vtbl := *(**[4]uintptr)(unsafe.Pointer(combridge.IUnknownFromUintptr(h.Ref())))
	if hr, _, _ := syscall.SyscallN(vtbl[3], h.Ref(), 0, 0); hr != 0 || !called {
		t.Fatal("WebMessageReceived callback did not round-trip")
	}
}

func TestWindowsWebViewFolderBoundary(t *testing.T) {
	const message = `"ftd:folder-drop:` + testDropID + `"`
	if folderMessageID(message) != testDropID {
		t.Fatal("valid folder drop message rejected")
	}
	for _, raw := range []string{`"ftd-test:directory-file"`, `"ftd:folder-drop:"`, `"C:\\fixture"`, `null`,
		`{"dropId":"` + testDropID + `"}`, `[` + message + `]`, `"ftd:folder-drop:` + testDropID + `\u0000extra"`} {
		if folderMessageID(raw) != "" {
			t.Fatal("malformed folder message accepted")
		}
	}
	const doc = testControlBase + "?reopen=2"
	if !isFolderSource(testControlBase, doc) || !isFolderSource(doc+"#fragment", doc) {
		t.Fatal("current document rejected after history cleanup")
	}
	for _, other := range []string{testControlBase + "?reopen=1", doc + "&extra=1", testControlBase + "/", "http://127.0.0.1:1/control", "about:blank"} {
		if isFolderSource(other, doc) {
			t.Fatal("unselected source accepted")
		}
	}
	c := &control{address: "127.0.0.1:31993"}
	dropSession(t, c)
	v := &nativeControl{desk: c, navigationID: 42, document: doc}
	v.beginDropDocument(41)
	if c.dropPage != nil {
		t.Fatal("stale navigation published a bridge")
	}
	v.beginDropDocument(42)
	old := c.dropPage
	if old == nil || v.dropPage != old {
		t.Fatal("current document missing")
	}
	old.entries[testDropID] = &folderDrop{path: "native"}
	v.endDropDocument()
	v.beginDropDocument(42)
	if c.dropPage != nil || len(old.entries) != 0 {
		t.Fatal("navigation retained an earlier selection")
	}
	v.navigationID = 43
	v.beginDropDocument(43)
	v.desk.offerDrop(old, testDropID, "late")
	if c.dropPage == nil || c.dropPage == old || len(c.dropPage.entries) != 0 {
		t.Fatal("document generation was reused")
	}
	v.destroyed = true
	v.exit()
	if c.dropPage != nil {
		t.Fatal("exiting window retained its bridge")
	}
}

func TestWindowsControlDroppedFolder(t *testing.T) {
	for _, path := range []string{"", `C:\`, `1:\dir`, `C:relative`, `C:\..\dir`, `C:\dir\..\dir`, `C:\a\\dir`, `C:\dir.`, `C:\dir `,
		`\\server\share\dir`, `\\?\C:\dir`, `\\.\C:\dir`, `C:\NUL\dir`, `C:\file:stream`, `C:/fixture`, "C:\\bad\nname", "C:\\bad\ufffd"} {
		if localDropPath(path) {
			t.Fatal("non-literal or non-local path accepted")
		}
	}
	root := t.TempDir()
	dir := filepath.Join(root, "行程 资料")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	identity := func() folderIdentity {
		t.Helper()
		id, release, ok := inspectDroppedFolder(dir)
		if !ok {
			t.Fatal("local directory rejected")
		}
		release()
		return id
	}
	before := identity()
	file := filepath.Join(dir, "fixture.txt")
	if err := os.WriteFile(file, nil, 0600); err != nil || before != identity() {
		t.Fatal("ordinary directory content changed its identity")
	}
	if _, release, ok := inspectDroppedFolder(file); ok {
		release()
		t.Fatal("ordinary file accepted")
	}
	if err := os.Rename(dir, dir+"-old"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(dir, 0700); err != nil || before == identity() {
		t.Fatal("replacement at the same path was not distinguished")
	}
	t.Run("reparse", func(t *testing.T) {
		link := filepath.Join(root, "alias")
		if err := os.Symlink(dir, link); err != nil {
			t.Skip("directory symlink creation not permitted")
		}
		if err := os.Mkdir(filepath.Join(dir, "child"), 0700); err != nil {
			t.Fatal(err)
		}
		for _, path := range []string{link, filepath.Join(link, "child")} {
			if _, release, ok := inspectDroppedFolder(path); ok {
				release()
				t.Fatal("reparse point accepted")
			}
		}
	})
}
