//go:build windows && windows_smoke

package main

import (
	"crypto/sha256"
	"fmt"
	"os"
)

// Dedicated CI executable only. The ephemeral port is published by Chromium
// in DevToolsActivePort beneath <dataDir>/private/WebView2.
func init() {
	controlWebViewArgs = "--remote-debugging-port=0 --remote-debugging-address=127.0.0.1"
	if os.Getenv("FTD_SMOKE_DIRECTORY") == "1" {
		diagnosticMessage = (*nativeControl).directoryProbe
	}
	// Record the result only after the actual default-browser handoff. Never
	// write a raw URL, and don't install an observer in the shipped executable.
	if receipt := os.Getenv("FTD_SMOKE_OPEN_RECEIPT"); receipt != "" {
		launchControlURL = func(raw string) error {
			err := shellOpenURL(raw)
			if out, e := os.OpenFile(receipt, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600); e == nil {
				fmt.Fprintf(out, "%x %t\n", sha256.Sum256([]byte(raw)), err == nil)
				out.Close()
			}
			return err
		}
	}
}
