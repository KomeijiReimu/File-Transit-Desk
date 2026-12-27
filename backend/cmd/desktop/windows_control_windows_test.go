//go:build windows

package main

import (
	"errors"
	"os"
	"strings"
	"sync"
	"syscall"
	"testing"
	"unsafe"

	"github.com/wailsapp/go-webview2/pkg/combridge"
)

const testControlBase = "http://127.0.0.1:31993/control"

func testControlLink() (string, error) {
	return testControlBase + "#key=" + strings.Repeat("A", 43), nil
}

type fakeControlWindow struct {
	dead    bool
	stops   int
	targets []string
	err     error
}

func (w *fakeControlWindow) alive() bool { return !w.dead }
func (w *fakeControlWindow) stop()       { w.stops++ }
func (w *fakeControlWindow) present(target string) error {
	w.targets = append(w.targets, target)
	return w.err
}

func TestWindowsControlConcurrentReopenAndClose(t *testing.T) {
	w := &fakeControlWindow{}
	created, signed := 0, 0
	owner := windowOwner{create: func() (controlWindow, error) {
		created++
		return w, nil
	}}
	launch := func() (string, error) {
		signed++
		return testControlLink()
	}
	var wg sync.WaitGroup
	for i := 0; i < 40; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := owner.show(launch, false); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	if created != 1 || signed != 1 || len(w.targets) != 40 || w.targets[0] == "" {
		t.Fatalf("created=%d signed=%d requests=%d", created, signed, len(w.targets))
	}
	for _, target := range w.targets[1:] {
		if target != "" {
			t.Fatal("activation navigated a live window")
		}
	}
	owner.close()
	owner.close()
	if err := owner.show(launch, false); !errors.Is(err, os.ErrClosed) || w.stops != 1 || created != 1 || signed != 1 {
		t.Fatal("close must be final and idempotent")
	}
}

func TestWindowsControlRefreshAndRecovery(t *testing.T) {
	var created []*fakeControlWindow
	owner := windowOwner{create: func() (controlWindow, error) {
		w := &fakeControlWindow{}
		created = append(created, w)
		return w, nil
	}}
	defer owner.close()
	for i := 0; i < 3; i++ {
		if err := owner.show(testControlLink, true); err != nil {
			t.Fatal(err)
		}
	}
	first := created[0]
	if len(created) != 1 || len(first.targets) != 3 || !isControlDocument(first.targets[1], testControlBase+"?reopen=1") || first.targets[1] == first.targets[2] {
		t.Fatal("refresh must navigate a new document in the same window")
	}
	first.dead = true
	if err := owner.show(testControlLink, false); err != nil || len(created) != 2 || first.stops != 1 || created[1].targets[0] == "" {
		t.Fatal("a dead window must be discarded before recreating")
	}
	created[1].err = errors.New("navigation failed")
	if err := owner.show(testControlLink, true); err == nil || created[1].stops != 1 || owner.window != nil {
		t.Fatal("a failed presentation must not stay cached")
	}
	if err := owner.show(testControlLink, false); err != nil || len(created) != 3 {
		t.Fatal("a failed presentation must be retryable")
	}
}

func TestWindowsControlNavigationBoundary(t *testing.T) {
	link, _ := testControlLink()
	for _, raw := range []string{
		strings.Replace(link, "127.0.0.1", "localhost", 1),
		strings.Replace(link, "127.0.0.1", "127.0.0.1@external.example", 1),
		strings.Replace(link, "31993", "65536", 1),
		strings.Replace(link, "31993", "31994", 1),
		strings.Replace(link, "/control", "/control/api/state", 1),
		strings.Replace(link, "/control", "/control?other", 1),
		"file:///control", "javascript:void(0)", "about:blank", link + "\r\n",
	} {
		window := &fakeControlWindow{}
		owner := windowOwner{base: testControlBase, create: func() (controlWindow, error) { return window, nil }}
		err := owner.show(func() (string, error) { return raw, nil }, false)
		if err == nil || strings.Contains(err.Error(), raw) || len(window.targets) != 0 || window.stops != 1 {
			t.Fatal("untrusted launch data was accepted, disclosed or not cleaned up")
		}
		if raw != link+"\r\n" && isControlDocument(raw, testControlBase) {
			t.Fatal("navigation outside the selected document allowed")
		}
	}
	if !isControlDocument(link, testControlBase) || !isControlDocument(testControlBase, testControlBase) || isControlDocument("", "") {
		t.Fatal("document must be pinned across fragment removal")
	}
}

func TestWindowsWebViewHandlerRegistration(t *testing.T) {
	registerWebViewEvents()
	registerWebViewEvents()
	// Exercise the real Win32 callback trampoline without a browser or HWND.
	var called bool
	handler := combridge.New[controllerCreated](func(hr int32, result *webController) {
		called = uint32(hr) == 0x80004005 && result == nil
	})
	defer handler.Close()
	obj := combridge.IUnknownFromUintptr(handler.Ref())
	vtbl := *(**[4]uintptr)(unsafe.Pointer(obj))
	hr, _, _ := syscall.SyscallN(vtbl[3], handler.Ref(), 0x80004005, 0)
	if hr != 0 || !called {
		t.Fatal("controller completion did not round-trip through the handler's Invoke slot")
	}
}

func TestWindowsWebViewABISlots(t *testing.T) {
	// SDK 1.0.2739.15 base-interface ordinals, including IUnknown.
	var c webControllerVtbl
	var w webViewVtbl
	var s webSettingsVtbl
	for _, slot := range []struct{ offset, index uintptr }{
		{unsafe.Offsetof(webEnvironmentVtbl{}.createController), 3},
		{unsafe.Offsetof(c.putVisible), 4}, {unsafe.Offsetof(c.putBounds), 6}, {unsafe.Offsetof(c.moveFocus), 12},
		{unsafe.Offsetof(c.positionChanged), 23}, {unsafe.Offsetof(c.close), 24}, {unsafe.Offsetof(c.getView), 25},
		{unsafe.Offsetof(webController4Vtbl{}.getAllowExternalDrop), 36}, {unsafe.Offsetof(webController4Vtbl{}.putAllowExternalDrop), 37},
		{unsafe.Offsetof(w.getSettings), 3}, {unsafe.Offsetof(w.navigate), 5}, {unsafe.Offsetof(w.addNavigationStarting), 7},
		{unsafe.Offsetof(w.addNavigationCompleted), 15}, {unsafe.Offsetof(w.addFrameNavigationStarting), 17},
		{unsafe.Offsetof(w.addProcessFailed), 25}, {unsafe.Offsetof(w.addNewWindowRequested), 44},
		{unsafe.Offsetof(s.putWebMessage), 6}, {unsafe.Offsetof(s.putStatusBar), 10}, {unsafe.Offsetof(s.putDevTools), 12},
		{unsafe.Offsetof(s.putContextMenus), 14}, {unsafe.Offsetof(s.putHostObjects), 16},
		{unsafe.Offsetof(webStartingVtbl{}.getURI), 3}, {unsafe.Offsetof(webStartingVtbl{}.putCancel), 8},
		{unsafe.Offsetof(webPopupVtbl{}.getURI), 3}, {unsafe.Offsetof(webPopupVtbl{}.putHandled), 6},
		{unsafe.Offsetof(webPopupVtbl{}.getHandled), 7},
		{unsafe.Offsetof(webPopupVtbl{}.getUserInitiated), 8}, {unsafe.Offsetof(webFailedVtbl{}.getFailedKind), 3},
		{unsafe.Offsetof(webCompletedVtbl{}.getSuccess), 3}, {unsafe.Offsetof(webCompletedVtbl{}.getErrorStatus), 4},
	} {
		if slot.offset != slot.index*unsafe.Sizeof(uintptr(0)) {
			t.Fatalf("wrong WebView2 slot %d at byte %d", slot.index, slot.offset)
		}
	}
}

func TestWindowsControlExternalLinks(t *testing.T) {
	for _, link := range []string{
		"http://127.0.0.1:8080/", "http://[::1]:8080/", "https://192.168.1.1:8443/share/example", "http://192.168.1.10/",
		"https://github.com/KomeijiReimu/File-Transit-Desk/releases/tag/v1.2.3",
	} {
		if !externalControlLink(link, testControlBase, true) || externalControlLink(link, testControlBase, false) {
			t.Error("guest and release links require a user gesture")
		}
	}
	for _, link := range []string{
		"http://127.0.0.1:31993/", "http://[::1]:31993/", testControlBase, testControlBase + "#key=secret",
		"http://127.0.0.1:9090/control", "https://user@127.0.0.1:9090/", "http://127.0.0.1:9090/#key=secret",
		"http://127.0.0.1:9090/?token=secret", "http://127.0.0.1:9090/%63ontrol", "file:///C:/", "javascript:void(0)",
		"https://github.com.invalid/KomeijiReimu/File-Transit-Desk/releases/tag/v1.2.3",
	} {
		if externalControlLink(link, testControlBase, true) {
			t.Error("control, credential-bearing or untrusted link allowed")
		}
	}
}
