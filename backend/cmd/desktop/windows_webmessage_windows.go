//go:build windows

package main

import (
	"encoding/json"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"unsafe"

	"github.com/wailsapp/go-webview2/pkg/combridge"
	"golang.org/x/sys/windows"
)

// Microsoft WebView2 SDK 1.0.2739.15, including the three IUnknown slots:
// https://github.com/wailsapp/go-webview2/blob/v1.0.23/scripts/WebView2.1.0.2739.15.idl
type webMessageArgs struct{ vtbl *webMessageVtbl }
type webMessageVtbl struct {
	combridge.IUnknownVtbl
	getSource, getJSON, tryGetString uintptr // 3..5
}

type webMessage2Vtbl struct {
	webMessageVtbl
	getAdditionalObjects uintptr // 6
}

type webObjects struct{ vtbl *webObjectsVtbl }
type webObjectsVtbl struct {
	combridge.IUnknownVtbl
	getCount, getValueAtIndex uintptr // 3..4
}

type webFileVtbl struct {
	combridge.IUnknownVtbl
	getPath uintptr // 3
}

type webMessageReceived func(*webView, *webMessageArgs)
type webSourceChanged func(*webView)

var registerWebMessage = sync.OnceFunc(func() {
	combridge.RegisterVTable[combridge.IUnknown, webSourceChanged]("{3C067F9F-5388-4772-8B48-79F7EF1AB37C}",
		func(this uintptr, sender *webView, _ uintptr) uintptr {
			combridge.Resolve[webSourceChanged](this)(sender)
			return 0
		})
	combridge.RegisterVTable[combridge.IUnknown, webMessageReceived]("{57213F19-00E6-49FA-8E07-898EA01ECBD2}",
		func(this uintptr, sender *webView, args *webMessageArgs) uintptr {
			combridge.Resolve[webMessageReceived](this)(sender, args)
			return 0
		})
})

func (v *nativeControl) installFolderMessages() {
	registerWebMessage()
	var settings *webSettings
	hr, _, _ := syscall.SyscallN(v.view.vtbl.getSettings, uintptr(unsafe.Pointer(v.view)), uintptr(unsafe.Pointer(&settings)))
	if int32(hr) < 0 || settings == nil {
		return
	}
	defer settings.vtbl.Release(unsafe.Pointer(settings))
	// Subscribe on the top-level view only, never ICoreWebView2Frame.
	if !addWebEvent[webSourceChanged](v.view, v.view.vtbl.addSourceChanged, func(sender *webView) {
		// History changes can leave the selected URL without a new navigation.
		if v.dropPage != nil && sender != nil && sender == v.view && !isFolderSource(webURI(unsafe.Pointer(sender), sender.vtbl.getSource), v.document) {
			v.endDropDocument()
		}
	}) || !addWebEvent[webMessageReceived](v.view, v.view.vtbl.addMessageReceived, v.folderMessage) {
		return
	}
	syscall.SyscallN(settings.vtbl.putWebMessage, uintptr(unsafe.Pointer(settings)), 1)
}

func webNavigationID(args unsafe.Pointer, getter uintptr) uint64 {
	var id uint64
	if hr, _, _ := syscall.SyscallN(getter, uintptr(args), uintptr(unsafe.Pointer(&id))); int32(hr) < 0 {
		return 0
	}
	return id
}

func (v *nativeControl) endDropDocument() {
	v.navigationID = 0
	if v.dropPage != nil {
		v.desk.mu.Lock()
		if v.desk.dropPage == v.dropPage {
			v.desk.dropPage = nil
		}
		clear(v.dropPage.entries)
		v.desk.mu.Unlock()
		v.dropPage = nil
	}
}

func (v *nativeControl) beginDropDocument(id uint64) {
	if v.exiting || id == 0 || id != v.navigationID || v.desk == nil {
		return
	}
	v.navigationID = 0
	base, revision, reopened := strings.Cut(v.document, "?reopen=")
	if base != "http://"+v.desk.address+"/control" {
		return
	}
	if reopened {
		if n, err := strconv.ParseUint(revision, 10, 64); err != nil || n == 0 || revision[0] == '0' {
			return
		}
	}
	v.dropPage = &dropDocument{inspect: inspectDroppedFolder, entries: make(map[dropID]*folderDrop)}
	v.desk.mu.Lock()
	v.desk.dropPage = v.dropPage
	v.desk.mu.Unlock()
}

func isFolderSource(source, document string) bool {
	// document is the exact loopback URL pinned by windowOwner.show. The
	// page may strip our cache-busting query via history.replaceState.
	base, _, _ := strings.Cut(document, "?reopen=")
	return isControlDocument(source, document) || isControlDocument(source, base)
}

// Only a windows_smoke binary can install this optional observer.
var diagnosticMessage func(*nativeControl, *webMessageArgs, string, string)

func folderMessageID(raw string) dropID {
	// WebMessageAsJson preserves embedded NULs that a string getter truncates.
	var message string
	if len(raw) > 512 || json.Unmarshal([]byte(raw), &message) != nil {
		return ""
	}
	id, ok := strings.CutPrefix(message, "ftd:folder-drop:")
	if !ok || !validDropID.MatchString(id) {
		return ""
	}
	return dropID(id)
}

func (v *nativeControl) folderMessage(sender *webView, args *webMessageArgs) {
	page := v.dropPage
	if v.exiting || page == nil || sender == nil || sender != v.view || args == nil {
		return
	}
	source, _, _ := strings.Cut(webURI(unsafe.Pointer(args), args.vtbl.getSource), "#")
	if !isFolderSource(source, v.document) || !isControlDocument(webURI(unsafe.Pointer(sender), sender.vtbl.getSource), source) {
		return
	}
	raw := webURI(unsafe.Pointer(args), args.vtbl.getJSON)
	id := folderMessageID(raw)
	if id == "" {
		if diagnosticMessage != nil {
			diagnosticMessage(v, args, source, raw)
		}
		return
	}
	item, _ := args.singleObject()
	if item == nil {
		return
	}
	defer item.Release()
	if path, _ := webFilePath(item); path != "" && page == v.dropPage && !v.exiting &&
		isControlDocument(webURI(unsafe.Pointer(sender), sender.vtbl.getSource), source) {
		v.desk.offerDrop(page, id, path)
	}
}

func webQuery(obj *combridge.IUnknownImpl, iid string) *combridge.IUnknownImpl {
	id, err := windows.GUIDFromString(iid)
	var result *combridge.IUnknownImpl
	if err != nil || obj.QueryInterface(&id, &result) != nil {
		return nil
	}
	return result
}

type objectFailure byte

const (
	noArgs2 objectFailure = iota + 1
	noCollection
	wrongCount
	noItem
)

func (a *webMessageArgs) singleObject() (*combridge.IUnknownImpl, objectFailure) {
	args2 := webQuery(combridge.IUnknownFromPointer(unsafe.Pointer(a)), "{06FC7AB7-C90C-4297-9389-33CA01CF6D5E}")
	if args2 == nil {
		return nil, noArgs2
	}
	defer args2.Release()
	t := *(**webMessage2Vtbl)(unsafe.Pointer(args2))
	var objects *webObjects
	hr, _, _ := syscall.SyscallN(t.getAdditionalObjects, uintptr(unsafe.Pointer(args2)), uintptr(unsafe.Pointer(&objects)))
	if int32(hr) < 0 || objects == nil {
		return nil, noCollection
	}
	defer objects.vtbl.Release(unsafe.Pointer(objects))
	if n, ok := webInt32(unsafe.Pointer(objects), objects.vtbl.getCount); !ok || n != 1 {
		return nil, wrongCount
	}
	var item *combridge.IUnknownImpl
	hr, _, _ = syscall.SyscallN(objects.vtbl.getValueAtIndex, uintptr(unsafe.Pointer(objects)), 0, uintptr(unsafe.Pointer(&item)))
	if int32(hr) < 0 || item == nil {
		return nil, noItem
	}
	return item, 0
}

func webFilePath(item *combridge.IUnknownImpl) (string, bool) {
	file := webQuery(item, "{F2C19559-6BC1-4583-A757-90021BE9AFEC}")
	if file == nil {
		return "", false
	}
	defer file.Release()
	f := *(**webFileVtbl)(unsafe.Pointer(file))
	return webURI(unsafe.Pointer(file), f.getPath), true
}
