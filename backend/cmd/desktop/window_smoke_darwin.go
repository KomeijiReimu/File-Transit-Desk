//go:build darwin && cgo && macos_smoke

package main

/*
#cgo CPPFLAGS: -DFTD_MACOS_SMOKE=1
#cgo LDFLAGS: -framework AppKit -framework WebKit
void ftdStartWindowSmoke(void);
*/
import "C"

import "os"

func init() {
	// The test runner also links the delegate tests, but only the separate
	// embedded desktop process should drive a real window.
	if os.Getenv("FTD_MAC_SMOKE_ORIGIN") != "" {
		C.ftdStartWindowSmoke()
	}
}
