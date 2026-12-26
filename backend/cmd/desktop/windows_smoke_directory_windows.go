//go:build windows && windows_smoke

package main

import (
	"encoding/json"
	"path/filepath"
	"syscall"
	"unsafe"

	"github.com/wailsapp/go-webview2/pkg/combridge"
	"golang.org/x/sys/windows"
)

// Only the smoke executable can reply to probes or inspect a filesystem handle.
type smokeViewVtbl struct {
	_        [32]uintptr
	postJSON uintptr // 32
}

type smokeHandleVtbl struct {
	combridge.IUnknownVtbl
	getKind, getPath uintptr // 3..4
}

type directoryProbeReply struct {
	Probe string `json:"probe"`
	Stage string `json:"stage"`
	Path  string `json:"path,omitempty"`
}

func smokeProbeName(raw string) string {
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

func (v *nativeControl) directoryProbe(args *webMessageArgs, source, raw string) {
	probe := smokeProbeName(raw)
	if probe == "" {
		return
	}
	page, sender := v.dropPage, v.view
	stage, path := args.directoryPath(probe)
	data, err := json.Marshal(directoryProbeReply{Probe: probe, Stage: stage, Path: path})
	if err != nil || v.exiting || v.dropPage != page || !isControlDocument(webURI(unsafe.Pointer(sender), sender.vtbl.getSource), source) {
		return
	}
	t := (*smokeViewVtbl)(unsafe.Pointer(sender.vtbl))
	syscall.SyscallN(t.postJSON, uintptr(unsafe.Pointer(sender)), uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(string(data)))))
}

func (a *webMessageArgs) directoryPath(probe string) (stage, path string) {
	item, failure := a.singleObject()
	if item == nil {
		return [...]string{noArgs2: "args2", noCollection: "objects", wrongCount: "count", noItem: "item"}[failure], ""
	}
	defer item.Release()
	switch probe {
	case "directory-file":
		var ok bool
		path, ok = webFilePath(item)
		if !ok {
			return "file", ""
		}
	case "directory-handle":
		handle := webQuery(item, "{C65100AC-0DE2-5551-A362-23D9BD1D0E1F}")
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
	if !filepath.IsAbs(path) {
		return "path", ""
	}
	return "ok", path
}
