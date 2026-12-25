//go:build darwin && cgo

package main

import (
	"context"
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
