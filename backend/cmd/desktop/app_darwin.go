//go:build darwin && cgo

package main

/*
#cgo LDFLAGS: -framework Foundation
#include <stdint.h>
#include <stdlib.h>
int ftdLoadAppKit(void);
void ftdRunApp(uintptr_t handle);
void ftdShowControl(const char *base, const char *key);
int ftdNeedsControl(void);
void ftdStopApp(void);
int ftdExerciseDelegate(uintptr_t handle);
*/
import "C"

import (
	"errors"
	"os"
	"regexp"
	"runtime"
	"runtime/cgo"
	"strconv"
	"strings"
	"sync"
	"unsafe"
)

// Only init can pin main to the original macOS process thread. AppKit itself
// is loaded later, exclusively by the graphical control owner.
func init() { runtime.LockOSThread() }

var nativeControlAvailable = sync.OnceValue(func() bool { return C.ftdLoadAppKit() != 0 })

func (*control) newControlWindow(root string) (func(func() (string, error), bool) error, func()) {
	if !nativeControlAvailable() {
		return newBrowserControlWindow(root)
	}
	return macControlWindow(func(base, key string) {
		address, token := C.CString(base), C.CString(key)
		defer C.free(unsafe.Pointer(address))
		defer C.free(unsafe.Pointer(token))
		C.ftdShowControl(address, token)
	})
}

// Only a canonical local endpoint and a base64url token may enter the document
// start script. Retain the endpoint, never the launch URL or the token.
var macControlLink = regexp.MustCompile(`^(http://127\.0\.0\.1:([1-9][0-9]{0,4})/control)#key=([a-zA-Z0-9_-]{43})$`)

func macControlWindow(present func(base, key string)) (func(func() (string, error), bool) error, func()) {
	var mu sync.Mutex
	var base string
	var closed bool
	show := func(launch func() (string, error), expired bool) error {
		mu.Lock()
		defer mu.Unlock()
		if closed {
			return os.ErrClosed
		}
		var key string
		if base == "" || expired || C.ftdNeedsControl() != 0 {
			raw, err := launch()
			match := macControlLink.FindStringSubmatch(raw)
			if err != nil || match == nil || base != "" && base != match[1] {
				return errors.New("无法打开控制中心。")
			}
			if _, err := strconv.ParseUint(match[2], 10, 16); err != nil {
				return errors.New("无法打开控制中心。")
			}
			base, key = strings.Clone(match[1]), match[3]
		}
		present(base, key)
		return nil
	}
	return show, func() {
		mu.Lock()
		defer mu.Unlock()
		closed = true
	}
}

type appCallbacks struct{ open, quit func() }

// The delegate has already checked for a new-window link activation in the
// control document. Neither of the two permitted actions needs a share path.
//
//export ftdExternalControlLink
func ftdExternalControlLink(raw, document *C.char) C.int {
	target := C.GoString(raw)
	if externalControlLink(target, C.GoString(document), true) &&
		(strings.HasSuffix(target, "/") || controlReleasePage.MatchString(target)) {
		return 1
	}
	return 0
}

//export ftdOpenControl
func ftdOpenControl(handle C.uintptr_t) {
	go cgo.Handle(handle).Value().(appCallbacks).open()
}

//export ftdQuitControl
func ftdQuitControl(handle C.uintptr_t) {
	cgo.Handle(handle).Value().(appCallbacks).quit()
}

func runControlApp(open, quit func(), wait func() error) error {
	if !nativeControlAvailable() {
		// Preserve the browser and file-based reopen path if AppKit is unavailable.
		go open()
		return wait()
	}
	handle := cgo.NewHandle(appCallbacks{open, quit})
	defer handle.Delete()
	result := make(chan error, 1)
	go func() {
		result <- wait()
		C.ftdStopApp()
	}()
	C.ftdRunApp(C.uintptr_t(handle))
	quit()
	return <-result
}

// Go test files cannot import C. Exercise the same delegate without starting
// NSApplication or requiring permission to automate Finder.
func exerciseAppDelegate(open, quit func()) bool {
	handle := cgo.NewHandle(appCallbacks{open, quit})
	defer handle.Delete()
	return C.ftdExerciseDelegate(C.uintptr_t(handle)) != 0
}
