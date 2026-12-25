//go:build darwin && cgo

package main

/*
#cgo LDFLAGS: -framework Foundation
#include <stdint.h>
int ftdLoadAppKit(void);
void ftdRunApp(uintptr_t handle);
void ftdStopApp(void);
int ftdExerciseDelegate(uintptr_t handle);
*/
import "C"

import (
	"runtime"
	"runtime/cgo"
)

// Only init can pin main to the original macOS process thread. AppKit itself
// is loaded later, exclusively by the graphical control owner.
func init() { runtime.LockOSThread() }

type appCallbacks struct{ open, quit func() }

//export ftdOpenControl
func ftdOpenControl(handle C.uintptr_t) {
	go cgo.Handle(handle).Value().(appCallbacks).open()
}

//export ftdQuitControl
func ftdQuitControl(handle C.uintptr_t) {
	cgo.Handle(handle).Value().(appCallbacks).quit()
}

func runControlApp(open, quit func(), wait func() error) error {
	if C.ftdLoadAppKit() == 0 {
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
