//go:build darwin && cgo && macos_smoke

package main

import (
	"strings"
	"testing"
)

func TestMacOSControlExternalLinks(t *testing.T) {
	const document = "http://127.0.0.1:38100/control"
	const release = "https://github.com/KomeijiReimu/File-Transit-Desk/releases/tag/v1.2.3"
	for i, target := range []string{
		"http://127.0.0.1:8080/", "http://[::1]:8080/", "https://192.168.1.1:8443/", "http://192.168.1.10/", release,
	} {
		if !exerciseControlLink(document, target, 1) {
			t.Errorf("allow case %d: expected one handoff only for a main-document link activation", i)
		}
	}
	for i, target := range []string{
		document, document + "#key=example", "http://127.0.0.1:38100/", "http://[::1]:38100/",
		"http://[::ffff:127.0.0.1]:38100/", "http://127.0.0.1:9090/control", "http://127.0.0.1:9090/share/example",
		"http://user@127.0.0.1:9090/", "http://127.0.0.1:9090/?token=example", "https://192.168.1.1/#key=example",
		"http://example.org/", "file:///control", "javascript:void(0)", "custom://127.0.0.1/",
		release + "?query", release + "#fragment", release + "/", strings.Replace(release, "github.com", "github.com.invalid", 1),
	} {
		if !exerciseControlLink(document, target, 0) {
			t.Errorf("deny case %d: expected navigation cancellation with no browser handoff", i)
		}
	}
}
