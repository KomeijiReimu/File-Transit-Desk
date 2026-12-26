package main

import (
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

var (
	controlReleasePage = regexp.MustCompile(`^https://github\.com/KomeijiReimu/File-Transit-Desk/releases/tag/v?[0-9]+\.[0-9]+\.[0-9]+$`)
	controlGuestPage   = regexp.MustCompile(`^/(?:share/[a-zA-Z0-9_-]+)?$`)
)

// Only the service's IP-based guest links and this product's release pages
// may leave the host. No Control API, credentials, queries or fragments.
func externalControlLink(raw, document string, userInitiated bool) bool {
	if !userInitiated || document == "" || strings.ContainsAny(raw, "?#%\\\" \t\r\n") {
		return false
	}
	if controlReleasePage.MatchString(raw) {
		return true
	}
	u, err := url.Parse(raw)
	if err != nil || u.User != nil || (u.Scheme != "http" && u.Scheme != "https") || !controlGuestPage.MatchString(u.Path) {
		return false
	}
	addr, err := netip.ParseAddr(u.Hostname())
	if err != nil || addr.IsUnspecified() || addr.IsMulticast() {
		return false
	}
	portText := u.Port()
	if portText == "" {
		if strings.HasSuffix(u.Host, ":") {
			return false
		}
		// WebView2 omits default ports when canonicalizing a link.
		portText = "80"
		if u.Scheme == "https" {
			portText = "443"
		}
	}
	port, err := strconv.ParseUint(portText, 10, 16)
	if err != nil || port == 0 {
		return false
	}
	control, err := url.Parse(document)
	return err == nil && (!addr.Unmap().IsLoopback() || strconv.FormatUint(port, 10) != control.Port())
}
