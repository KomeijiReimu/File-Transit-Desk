//go:build windows

package main

import (
	"log"
	"strings"
	"sync"
	"syscall"
	"unsafe"

	"github.com/wailsapp/go-webview2/pkg/combridge"
	"github.com/wailsapp/go-webview2/webviewloader"
)

// combridge owns the COM references (including callbacks that outlive a failed
// creation). Register the WebView2 IDL trampolines once, never per reopening.
type controllerCreated func(int32, *webController)
type navigationStarting func(*webStartingArgs)
type navigationCompleted func(*webCompletedArgs)
type newWindowRequested func(*webPopupArgs)
type processFailed func(*webFailedArgs)

var registerWebViewEvents = sync.OnceFunc(func() {
	combridge.RegisterVTable[combridge.IUnknown, controllerCreated]("{6C4819F3-C9B7-4260-8127-C9F5BDE7F68C}",
		func(this uintptr, hr int32, controller *webController) uintptr {
			combridge.Resolve[controllerCreated](this)(hr, controller)
			return 0
		})
	combridge.RegisterVTable[combridge.IUnknown, navigationStarting]("{9ADBE429-F36D-432B-9DDC-F8881FBD76E3}",
		func(this, _ uintptr, args *webStartingArgs) uintptr {
			combridge.Resolve[navigationStarting](this)(args)
			return 0
		})
	combridge.RegisterVTable[combridge.IUnknown, navigationCompleted]("{D33A35BF-1C49-4F98-93AB-006E0533FE1C}",
		func(this, _ uintptr, args *webCompletedArgs) uintptr {
			combridge.Resolve[navigationCompleted](this)(args)
			return 0
		})
	combridge.RegisterVTable[combridge.IUnknown, newWindowRequested]("{D4C185FE-C81C-4989-97AF-2D3FA7AB5651}",
		func(this, _ uintptr, args *webPopupArgs) uintptr {
			combridge.Resolve[newWindowRequested](this)(args)
			return 0
		})
	combridge.RegisterVTable[combridge.IUnknown, processFailed]("{79E0AEA4-990B-42D9-AA1D-0FCC2E5BC7F1}",
		func(this, _ uintptr, args *webFailedArgs) uintptr {
			combridge.Resolve[processFailed](this)(args)
			return 0
		})
})

func (v *nativeControl) EnvironmentCompleted(code webviewloader.HRESULT, env *webviewloader.ICoreWebView2Environment) webviewloader.HRESULT {
	if code < 0 || env == nil || v.exiting {
		v.exit()
		return 0
	}
	handler := combridge.New[controllerCreated](v.created)
	defer handler.Close()
	environment := (*webEnvironment)(unsafe.Pointer(env))
	hr, _, _ := syscall.SyscallN(environment.vtbl.createController, uintptr(unsafe.Pointer(env)), v.hwnd, handler.Ref())
	if int32(hr) < 0 {
		v.exit()
	}
	return 0
}

func (v *nativeControl) created(hr int32, controller *webController) {
	if hr < 0 || controller == nil || v.exiting {
		v.exit()
		return
	}
	controller.vtbl.AddRef(unsafe.Pointer(controller))
	v.controller = controller
	if !controller.enableExternalDrop() {
		log.Print("无法确认 WebView2 已启用外部拖放。请用「添加共享内容」选择文件或文件夹。")
	}
	winUser.NewProc("KillTimer").Call(v.hwnd, loadingTimer)
	if v.loading != 0 {
		v.visible(0) // Keep the native label in front until the first Navigate succeeds.
	}
	v.view = controller.getView()
	if v.view == nil || !v.configure() {
		v.exit()
		return
	}
	// This is optional. Missing messaging support leaves the system picker
	// available, without relaxing any other setting or changing the host.
	v.installFolderMessages()
	winUser.NewProc("KillTimer").Call(v.hwnd, 1)
	v.resize()
	close(v.ready)
}

func addWebEvent[T any](view *webView, proc uintptr, fn T) bool {
	handler := combridge.New[T](fn)
	defer handler.Close()
	var token int64 // EventRegistrationToken.value
	hr, _, _ := syscall.SyscallN(proc, uintptr(unsafe.Pointer(view)), handler.Ref(), uintptr(unsafe.Pointer(&token)))
	return int32(hr) >= 0
}

func (v *nativeControl) configure() bool {
	t := v.view.vtbl
	return v.view.restrictSettings() &&
		addWebEvent[navigationStarting](v.view, t.addNavigationStarting, func(a *webStartingArgs) {
			if v.allowNavigation(a) {
				v.endDropDocument()
				v.navigationID = webNavigationID(unsafe.Pointer(a), a.vtbl.getNavigationID)
			}
		}) &&
		addWebEvent[navigationStarting](v.view, t.addFrameNavigationStarting, func(a *webStartingArgs) { v.allowNavigation(a) }) &&
		addWebEvent[newWindowRequested](v.view, t.addNewWindowRequested, v.popup) &&
		addWebEvent[processFailed](v.view, t.addProcessFailed, func(a *webFailedArgs) {
			kind, ok := webInt32(unsafe.Pointer(a), a.vtbl.getFailedKind)
			if !ok || kind == webBrowserExited || kind == webRendererExited {
				v.failed()
			}
		}) &&
		addWebEvent[navigationCompleted](v.view, t.addNavigationCompleted, func(a *webCompletedArgs) {
			if success, ok := webInt32(unsafe.Pointer(a), a.vtbl.getSuccess); !ok || success == 0 {
				if status, ok := webInt32(unsafe.Pointer(a), a.vtbl.getErrorStatus); !ok || status != webOperationCanceled {
					v.failed()
				}
			} else {
				v.beginDropDocument(webNavigationID(unsafe.Pointer(a), a.vtbl.getNavigationID))
			}
		})
}

func (v *nativeControl) popup(a *webPopupArgs) {
	if a == nil || a.vtbl == nil {
		return
	}
	hr, _, _ := syscall.SyscallN(a.vtbl.putHandled, uintptr(unsafe.Pointer(a)), 1)
	if int32(hr) < 0 || v.exiting {
		return
	}
	user, ok := webInt32(unsafe.Pointer(a), a.vtbl.getUserInitiated)
	if !ok || user == 0 {
		return
	}
	// Resolve the borrowed COM arguments on this STA before returning to WebView2.
	uri := webURI(unsafe.Pointer(a), a.vtbl.getURI)
	go openControlLink(uri, v.document, true)
}

func (v *nativeControl) allowNavigation(a *webStartingArgs) bool {
	if !isControlDocument(webURI(unsafe.Pointer(a), a.vtbl.getURI), v.document) {
		syscall.SyscallN(a.vtbl.putCancel, uintptr(unsafe.Pointer(a)), 1)
		return false
	}
	return true
}

func isControlDocument(uri, document string) bool {
	base, _, _ := strings.Cut(uri, "#")
	return document != "" && base == document
}

func (v *nativeControl) release() {
	v.endDropDocument()
	// Controller.Close unregisters every WebView2 event handler. Never do it
	// from the event itself or from a goroutine outside the owning apartment.
	if v.controller != nil {
		syscall.SyscallN(v.controller.vtbl.close, uintptr(unsafe.Pointer(v.controller)))
		v.controller.vtbl.Release(unsafe.Pointer(v.controller))
		v.controller = nil
	}
	if v.view != nil {
		v.view.vtbl.Release(unsafe.Pointer(v.view))
		v.view = nil
	}
}
