//go:build darwin && cgo && macos_smoke

package main

/*
#cgo CPPFLAGS: -DFTD_MACOS_SMOKE=1
#cgo LDFLAGS: -framework AppKit -framework WebKit
void ftdStartWindowSmoke(void);
*/
import "C"

import (
	"os"
	"path/filepath"
	"time"
)

func main() {
	root := os.Getenv("FTD_MAC_SMOKE_ROOT")
	// LaunchServices does not make the app a child of the Python runner. Bound
	// its own lifetime even if the launcher disappears or AppKit stops pumping.
	deadline := time.AfterFunc(55*time.Second, func() { os.Exit(124) })
	if !filepath.IsAbs(root) || os.Getenv("FTD_MAC_SMOKE_ORIGIN") == "" ||
		len(os.Args) != 3 || os.Args[1] != "-data" || os.Args[2] != filepath.Join(root, "profile") || os.Chdir(root) != nil {
		os.Exit(1)
	}
	C.ftdStartWindowSmoke()
	// Wait for run's deferred cleanup, not just the UI probe's last click.
	if err := run(); err != nil || !deadline.Stop() {
		os.Exit(1)
	}
	if os.WriteFile("exited.new", []byte("ok\n"), 0600) != nil || os.Rename("exited.new", "exited") != nil {
		os.Exit(1)
	}
}
