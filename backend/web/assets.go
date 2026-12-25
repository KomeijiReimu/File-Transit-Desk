// Package web serves the same immutable Vue build to the host and visitors.
package web

import (
	"io/fs"
	"mime"
	"path"
	"strings"
)

type Asset struct {
	Bytes                     []byte
	ContentType, CacheControl string
}

var assets = make(map[string]Asset)

func Available() bool { return len(assets["index.html"].Bytes) != 0 }

// Lookup never falls back to the SPA for missing scripts, control APIs or
// sharing endpoints. The desk listener and the guest listener have different
// navigation surfaces, even though their immutable chunks are shared.
func Lookup(urlPath string, control bool) (Asset, bool) {
	return lookup(assets, urlPath, control)
}

func lookup(build map[string]Asset, urlPath string, control bool) (Asset, bool) {
	name, absolute := strings.CutPrefix(urlPath, "/")
	if !absolute || strings.ContainsAny(name, "\\\x00") || (name != "" && !fs.ValidPath(name)) {
		return Asset{}, false
	}
	prefix, _, _ := strings.Cut(name, "/")
	if prefix == "api" || prefix == "t" || prefix == "control" && (!control || name != "control") {
		return Asset{}, false
	}
	if name == "control" || !control && prefix != "assets" && path.Ext(name) == "" {
		name = "index.html"
	}
	a, ok := build[name]
	return a, ok
}

func assetFor(name string, data []byte) Asset {
	cache := "no-cache"
	if strings.HasPrefix(name, "assets/") {
		cache = "public, max-age=31536000, immutable"
	}
	// The Windows registry may associate .js with text/plain, which browsers
	// reject for ES modules. Don't depend on system MIME mappings for the app.
	contentType := map[string]string{".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml"}[path.Ext(name)]
	if contentType == "" {
		contentType = mime.TypeByExtension(path.Ext(name))
	}
	return Asset{Bytes: data, ContentType: contentType, CacheControl: cache}
}
