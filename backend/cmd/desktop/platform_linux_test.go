package main

import (
	"errors"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

type openerLog chan string

func (messages openerLog) Write(p []byte) (int, error) {
	messages <- string(p)
	return len(p), nil
}

func TestLinuxControlReopenWhileBrowserRunning(t *testing.T) {
	bin := t.TempDir()
	t.Setenv("PATH", bin)
	// Only the second opener can release the first. The FIFO rendezvous works
	// regardless of which child the scheduler runs first.
	gate := filepath.Join(bin, "gate")
	if err := syscall.Mkfifo(gate, 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GATE", gate)
	const opener = `#!/bin/sh
case "$1" in
  first) read -r value < "$GATE" && [ "$value" = second ] || exit 0 ;;
  second) echo second > "$GATE" || exit 0 ;;
  *) exit 0 ;;
esac
exit 1
`
	if err := os.WriteFile(filepath.Join(bin, "xdg-open"), []byte(opener), 0700); err != nil {
		t.Fatal(err)
	}
	// Both helpers exit nonzero, so each sanitized message also confirms Wait
	// has reaped one child before the test removes its temporary directory.
	logs := make(openerLog, 2)
	defer log.SetOutput(log.Writer())
	defer log.SetFlags(log.Flags())
	log.SetOutput(logs)
	log.SetFlags(0)
	show, closeWindow := newBrowserControlWindow("")
	defer closeWindow()
	done := make(chan error, 1)
	go func() {
		for _, name := range []string{"first", "second"} {
			if err := show(func() (string, error) { return name, nil }, false); err != nil {
				done <- err
				return
			}
		}
		done <- nil
	}()
	deadline := time.After(5 * time.Second)
	for reaped := 0; reaped < 2 || done != nil; {
		select {
		case err := <-done:
			done = nil
			if err != nil {
				t.Error("opener exit status returned as a start error")
			}
		case line := <-logs:
			reaped++
			if line != "未能打开控制中心。请先退出程序，再用 -no-open 重新启动。\n" {
				t.Error("expected only the sanitized opener diagnostic")
			}
		case <-deadline:
			// Keep both ends open until a regressed synchronous launcher
			// returns, so neither shell can be left waiting for its peer.
			if f, err := os.OpenFile(gate, os.O_RDWR, 0); err == nil {
				defer f.Close()
				_, _ = f.WriteString("abort\n")
				if done != nil {
					select {
					case <-done:
					case <-time.After(time.Second):
					}
				}
			}
			t.Fatal("both openers must be dispatched and reaped")
		}
	}
}

func TestLinuxControlOpenerStartFailure(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	show, closeWindow := newBrowserControlWindow("")
	defer closeWindow()
	if err := show(func() (string, error) { return "unused", nil }, false); !errors.Is(err, exec.ErrNotFound) {
		t.Fatal("missing opener must return a synchronous start error")
	}
}
