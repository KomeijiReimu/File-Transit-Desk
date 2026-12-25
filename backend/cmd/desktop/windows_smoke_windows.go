//go:build windows && windows_smoke

package main

// Dedicated CI executable only. The ephemeral port is published by Chromium
// in DevToolsActivePort beneath <dataDir>/private/WebView2.
func init() {
	controlWebViewArgs = "--remote-debugging-port=0 --remote-debugging-address=127.0.0.1"
}
