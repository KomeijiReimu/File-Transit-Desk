//go:build windows && windows_smoke

package main

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"unsafe"

	"github.com/wailsapp/go-webview2/pkg/combridge"
	"golang.org/x/sys/windows"
)

// Microsoft WebView2 SDK 1.0.2739.15, including the three IUnknown slots:
// https://github.com/wailsapp/go-webview2/blob/v1.0.23/scripts/WebView2.1.0.2739.15.idl
// Only the smoke executable needs these extra slots of ICoreWebView2.
type smokeViewVtbl struct {
	_                  [4]uintptr
	getSource          uintptr // 4
	_                  [27]uintptr
	postJSON           uintptr // 32
	_                  uintptr
	addMessageReceived uintptr // 34
}

type smokeMessageArgs struct{ vtbl *smokeMessageVtbl }
type smokeMessageVtbl struct {
	combridge.IUnknownVtbl
	getSource, getJSON, tryGetString uintptr // 3..5
}

type smokeMessage2Vtbl struct {
	smokeMessageVtbl
	getAdditionalObjects uintptr // 6
}

type smokeObjects struct{ vtbl *smokeObjectsVtbl }
type smokeObjectsVtbl struct {
	combridge.IUnknownVtbl
	getCount, getValueAtIndex uintptr // 3..4
}

type smokeFileVtbl struct {
	combridge.IUnknownVtbl
	getPath uintptr // 3
}

type smokeHandleVtbl struct {
	combridge.IUnknownVtbl
	getKind, getPath uintptr // 3..4
}

type smokeMessageReceived func(*webView, *smokeMessageArgs)

var registerSmokeMessage = sync.OnceFunc(func() {
	combridge.RegisterVTable[combridge.IUnknown, smokeMessageReceived]("{57213F19-00E6-49FA-8E07-898EA01ECBD2}",
		func(this uintptr, sender *webView, args *smokeMessageArgs) uintptr {
			combridge.Resolve[smokeMessageReceived](this)(sender, args)
			return 0
		})
})

func installDirectoryProbe(v *nativeControl) bool {
	registerSmokeMessage()
	var settings *webSettings
	hr, _, _ := syscall.SyscallN(v.view.vtbl.getSettings, uintptr(unsafe.Pointer(v.view)), uintptr(unsafe.Pointer(&settings)))
	if int32(hr) < 0 || settings == nil {
		return false
	}
	defer settings.vtbl.Release(unsafe.Pointer(settings))
	// Subscribe on the top-level view only, never ICoreWebView2Frame.
	t := (*smokeViewVtbl)(unsafe.Pointer(v.view.vtbl))
	if !addWebEvent[smokeMessageReceived](v.view, t.addMessageReceived, v.directoryProbe) {
		return false
	}
	hr, _, _ = syscall.SyscallN(settings.vtbl.putWebMessage, uintptr(unsafe.Pointer(settings)), 1)
	return int32(hr) >= 0
}

type directoryProbeReply struct {
	Probe string `json:"probe"`
	Stage string `json:"stage"`
	Path  string `json:"path,omitempty"`
}

func smokeProbeName(raw string) string {
	// Decode WebMessageAsJson rather than treating LPWSTR as the payload:
	// an embedded NUL in a JS string must not truncate it to a valid name.
	var message string
	if json.Unmarshal([]byte(raw), &message) != nil {
		return ""
	}
	switch message {
	case "ftd-test:directory-file":
		return "directory-file"
	case "ftd-test:directory-handle":
		return "directory-handle"
	}
	return ""
}

func smokeProbeSource(source, document string) bool {
	// document is the exact loopback URL pinned by windowOwner.show. The
	// page may strip our cache-busting query via history.replaceState.
	base, _, _ := strings.Cut(document, "?reopen=")
	return isControlDocument(source, document) || isControlDocument(source, base)
}

func (v *nativeControl) directoryProbe(sender *webView, args *smokeMessageArgs) {
	if v.exiting || sender == nil || sender != v.view || args == nil {
		return
	}
	source, _, _ := strings.Cut(webURI(unsafe.Pointer(args), args.vtbl.getSource), "#")
	if !smokeProbeSource(source, v.document) {
		return
	}
	probe := smokeProbeName(webURI(unsafe.Pointer(args), args.vtbl.getJSON))
	if probe == "" {
		return
	}
	stage, path := args.directoryPath(probe)
	data, err := json.Marshal(directoryProbeReply{Probe: probe, Stage: stage, Path: path})
	if err != nil {
		return
	}
	// Stay on the STA. Check the live top-level URL before posting; WebView2
	// discards the queued message if a navigation intervenes before delivery.
	t := (*smokeViewVtbl)(unsafe.Pointer(sender.vtbl))
	if v.exiting || !isControlDocument(webURI(unsafe.Pointer(sender), t.getSource), source) {
		return
	}
	syscall.SyscallN(t.postJSON, uintptr(unsafe.Pointer(sender)), uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(string(data)))))
}

func smokeQuery(obj *combridge.IUnknownImpl, iid string) *combridge.IUnknownImpl {
	id, err := windows.GUIDFromString(iid)
	var result *combridge.IUnknownImpl
	if err != nil || obj.QueryInterface(&id, &result) != nil {
		return nil
	}
	return result
}

func (a *smokeMessageArgs) directoryPath(probe string) (stage, path string) {
	args2 := smokeQuery(combridge.IUnknownFromPointer(unsafe.Pointer(a)), "{06FC7AB7-C90C-4297-9389-33CA01CF6D5E}")
	if args2 == nil {
		return "args2", ""
	}
	defer args2.Release()
	t := *(**smokeMessage2Vtbl)(unsafe.Pointer(args2))
	var objects *smokeObjects
	hr, _, _ := syscall.SyscallN(t.getAdditionalObjects, uintptr(unsafe.Pointer(args2)), uintptr(unsafe.Pointer(&objects)))
	if int32(hr) < 0 || objects == nil {
		return "objects", ""
	}
	defer objects.vtbl.Release(unsafe.Pointer(objects))
	if n, ok := webInt32(unsafe.Pointer(objects), objects.vtbl.getCount); !ok || n != 1 {
		return "count", ""
	}
	var item *combridge.IUnknownImpl
	hr, _, _ = syscall.SyscallN(objects.vtbl.getValueAtIndex, uintptr(unsafe.Pointer(objects)), 0, uintptr(unsafe.Pointer(&item)))
	if int32(hr) < 0 || item == nil {
		return "item", ""
	}
	defer item.Release()
	switch probe {
	case "directory-file":
		file := smokeQuery(item, "{F2C19559-6BC1-4583-A757-90021BE9AFEC}")
		if file == nil {
			return "file", ""
		}
		defer file.Release()
		f := *(**smokeFileVtbl)(unsafe.Pointer(file))
		path = webURI(unsafe.Pointer(file), f.getPath)
	case "directory-handle":
		handle := smokeQuery(item, "{C65100AC-0DE2-5551-A362-23D9BD1D0E1F}")
		if handle == nil {
			return "handle", ""
		}
		defer handle.Release()
		h := *(**smokeHandleVtbl)(unsafe.Pointer(handle))
		const directory = 1 // COREWEBVIEW2_FILE_SYSTEM_HANDLE_KIND_DIRECTORY
		if kind, ok := webInt32(unsafe.Pointer(handle), h.getKind); !ok || kind != directory {
			return "kind", ""
		}
		path = webURI(unsafe.Pointer(handle), h.getPath)
	}
	// No filesystem access. The smoke driver compares this result with the
	// isolated directory it supplied, including for File (which has no Kind).
	if !filepath.IsAbs(path) {
		return "path", ""
	}
	return "ok", path
}
