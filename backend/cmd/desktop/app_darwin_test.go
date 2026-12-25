//go:build darwin && cgo

package main

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"
	"time"
)

func TestMacOSControlReopen(t *testing.T) {
	ctx, quit := context.WithCancel(context.Background())
	defer quit()
	opened := make(chan struct{}, 2)
	if !exerciseAppDelegate(func() { opened <- struct{}{} }, quit) {
		t.Fatal("AppKit must not create a window or terminate the process")
	}
	if ctx.Err() == nil {
		t.Fatal("native quit did not request graceful shutdown")
	}
	for range 2 {
		select {
		case <-opened:
		case <-time.After(2 * time.Second):
			t.Fatal("expected both initial launch and Finder reopen callbacks")
		}
	}
}

func TestMacOSControlWindow(t *testing.T) {
	const endpoint = "http://127.0.0.1:38100/control"
	var launches, shows int
	launch := func() (string, error) {
		launches++
		return endpoint + "#key=" + strings.Repeat("x", 43), nil
	}
	show, closeWindow := macControlWindow(func(base, key string) {
		shows++
		if base != endpoint || (key != "") != (shows == 1 || shows == 3) {
			t.Fatal("only launch and session recovery may inject a key")
		}
	})
	for _, expired := range []bool{false, false, true, false} {
		if err := show(launch, expired); err != nil {
			t.Fatal("failed to present control window")
		}
	}
	closeWindow()
	if !errors.Is(show(launch, true), os.ErrClosed) || launches != 2 || shows != 4 {
		t.Fatal("reopen or teardown unnecessarily requested a new session")
	}
}

func TestMacOSControlNavigationBoundary(t *testing.T) {
	const base = "http://127.0.0.1:38100/control"
	key := strings.Repeat("x", 43)
	var shows int
	show, closeWindow := macControlWindow(func(_, _ string) { shows++ })
	defer closeWindow()
	if err := show(func() (string, error) { return base + "#key=" + key, nil }, false); err != nil {
		t.Fatal("valid local launch rejected")
	}
	for _, bad := range []string{
		"http://127.0.0.1:38101/control", "http://127.0.0.1:65536/control",
		"http://127.0.0.1:38100@example.org/control", "http://localhost:38100/control",
		base + "/api/system", base + "?query", base + "#hash", "file:///control",
	} {
		if err := show(func() (string, error) { return bad + "#key=" + key, nil }, true); err == nil {
			t.Fatal("accepted a different endpoint")
		}
	}
	for _, bad := range []string{"", key + "x", key[:42] + "'", key + "\n"} {
		if err := show(func() (string, error) { return base + "#key=" + bad, nil }, true); err == nil {
			t.Fatal("accepted a malformed launch key")
		}
	}
	if shows != 1 {
		t.Fatal("malformed launch reached WebKit")
	}
}
