//go:build windows

package main

import (
	"errors"
	"os"
	"strings"
	"sync"
	"testing"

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
	var view nativeControl
	handler := combridge.New[controllerCreated](view.created)
	defer handler.Close()
	if combridge.Resolve[controllerCreated](handler.Ref()) == nil {
		t.Fatal("missing WebView2 callback")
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
