//go:build windows && windows_smoke

package main

import "os"

// Dedicated CI executable only. The ephemeral port is published by Chromium
// in DevToolsActivePort beneath <dataDir>/private/WebView2.
func init() {
	controlWebViewArgs = "--remote-debugging-port=0 --remote-debugging-address=127.0.0.1"
	if os.Getenv("FTD_SMOKE_DIRECTORY") == "1" {
		diagnosticMessage = (*nativeControl).directoryProbe
	}
}
