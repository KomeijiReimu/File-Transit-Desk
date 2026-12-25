//go:build windows

package main

import (
	"strings"
	"sync"
	"unsafe"

	"github.com/wailsapp/go-webview2/pkg/combridge"
	wv "github.com/wailsapp/go-webview2/pkg/webview2"
	"github.com/wailsapp/go-webview2/webviewloader"
	"golang.org/x/sys/windows"
)

// combridge owns the COM references (including callbacks that outlive a failed
// creation). Register the WebView2 IDL trampolines once, never per reopening.
type controllerCreated func(uintptr, *wv.ICoreWebView2Controller)
type navigationStarting func(*wv.ICoreWebView2NavigationStartingEventArgs)
type navigationCompleted func(*wv.ICoreWebView2NavigationCompletedEventArgs)
type newWindowRequested func(*wv.ICoreWebView2NewWindowRequestedEventArgs)
type processFailed func(*wv.ICoreWebView2ProcessFailedEventArgs)

var registerWebViewEvents = sync.OnceFunc(func() {
	combridge.RegisterVTable[combridge.IUnknown, controllerCreated]("{6C4819F3-C9B7-4260-8127-C9F5BDE7F68C}",
		func(this, hr uintptr, controller *wv.ICoreWebView2Controller) uintptr {
			combridge.Resolve[controllerCreated](this)(hr, controller)
			return 0
		})
	combridge.RegisterVTable[combridge.IUnknown, navigationStarting]("{9ADBE429-F36D-432B-9DDC-F8881FBD76E3}",
		func(this, _ uintptr, args *wv.ICoreWebView2NavigationStartingEventArgs) uintptr {
			combridge.Resolve[navigationStarting](this)(args)
			return 0
		})
	combridge.RegisterVTable[combridge.IUnknown, navigationCompleted]("{D33A35BF-1C49-4F98-93AB-006E0533FE1C}",
		func(this, _ uintptr, args *wv.ICoreWebView2NavigationCompletedEventArgs) uintptr {
			combridge.Resolve[navigationCompleted](this)(args)
			return 0
		})
	combridge.RegisterVTable[combridge.IUnknown, newWindowRequested]("{D4C185FE-C81C-4989-97AF-2D3FA7AB5651}",
		func(this, _ uintptr, args *wv.ICoreWebView2NewWindowRequestedEventArgs) uintptr {
			combridge.Resolve[newWindowRequested](this)(args)
			return 0
		})
	combridge.RegisterVTable[combridge.IUnknown, processFailed]("{79E0AEA4-990B-42D9-AA1D-0FCC2E5BC7F1}",
		func(this, _ uintptr, args *wv.ICoreWebView2ProcessFailedEventArgs) uintptr {
			combridge.Resolve[processFailed](this)(args)
			return 0
		})
})

// v1.0.23 generates pointer arguments even for some IDL values (HWND, BOOL)
// and misses an indirection on LPWSTR outputs. Use its named vtable slots with
// the native ABI for those calls, not the generated convenience methods.
func (v *nativeControl) EnvironmentCompleted(code webviewloader.HRESULT, env *webviewloader.ICoreWebView2Environment) webviewloader.HRESULT {
	if code < 0 || env == nil || v.exiting {
		v.exit()
		return 0
	}
	handler := combridge.New[controllerCreated](v.created)
	defer handler.Close()
	environment := (*wv.ICoreWebView2Environment)(unsafe.Pointer(env))
	hr, _, _ := environment.Vtbl.CreateCoreWebView2Controller.Call(uintptr(unsafe.Pointer(env)), v.hwnd, handler.Ref())
	if int32(hr) < 0 {
		v.exit()
	}
	return 0
}

func (v *nativeControl) created(hr uintptr, controller *wv.ICoreWebView2Controller) {
	if int32(hr) < 0 || controller == nil || v.exiting {
		v.exit()
		return
	}
	controller.AddRef()
	v.controller = controller
	view, err := controller.GetCoreWebView2()
	if err != nil || view == nil {
		v.exit()
		return
	}
	v.view = view
	if !v.configure() {
		v.exit()
		return
	}
	winUser.NewProc("KillTimer").Call(v.hwnd, 1)
	v.resize()
	close(v.ready)
}

func addWebEvent[T any](view *wv.ICoreWebView2, proc wv.ComProc, fn T) bool {
	handler := combridge.New[T](fn)
	defer handler.Close()
	var token wv.EventRegistrationToken
	hr, _, _ := proc.Call(uintptr(unsafe.Pointer(view)), handler.Ref(), uintptr(unsafe.Pointer(&token)))
	return int32(hr) >= 0
}

func (v *nativeControl) configure() bool {
	settings, err := v.view.GetSettings()
	if err != nil || settings == nil {
		return false
	}
	defer settings.Vtbl.CallRelease(unsafe.Pointer(settings))
	s := settings.Vtbl
	for _, disable := range []wv.ComProc{s.PutAreDevToolsEnabled, s.PutIsStatusBarEnabled,
		s.PutAreDefaultContextMenusEnabled, s.PutAreHostObjectsAllowed, s.PutIsWebMessageEnabled} {
		if hr, _, _ := disable.Call(uintptr(unsafe.Pointer(settings)), 0); int32(hr) < 0 {
			return false
		}
	}
	t := v.view.Vtbl
	return addWebEvent[navigationStarting](v.view, t.AddNavigationStarting, v.starting) &&
		addWebEvent[navigationStarting](v.view, t.AddFrameNavigationStarting, v.starting) &&
		addWebEvent[newWindowRequested](v.view, t.AddNewWindowRequested, v.popup) &&
		addWebEvent[processFailed](v.view, t.AddProcessFailed, func(a *wv.ICoreWebView2ProcessFailedEventArgs) {
			kind, err := a.GetProcessFailedKind()
			if err != nil || kind == wv.COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED || kind == wv.COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED {
				v.failed()
			}
		}) &&
		addWebEvent[navigationCompleted](v.view, t.AddNavigationCompleted, func(a *wv.ICoreWebView2NavigationCompletedEventArgs) {
			if ok, _ := a.GetIsSuccess(); !ok {
				if status, _ := a.GetWebErrorStatus(); status != wv.COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED {
					v.failed()
				}
			}
		})
}

func (v *nativeControl) popup(a *wv.ICoreWebView2NewWindowRequestedEventArgs) {
	a.Vtbl.PutHandled.Call(uintptr(unsafe.Pointer(a)), 1)
	user, err := a.GetIsUserInitiated()
	if err != nil || !user {
		return
	}
	var ptr *uint16
	hr, _, _ := a.Vtbl.GetUri.Call(uintptr(unsafe.Pointer(a)), uintptr(unsafe.Pointer(&ptr)))
	if ptr != nil {
		defer windows.CoTaskMemFree(unsafe.Pointer(ptr))
		if int32(hr) >= 0 {
			go openControlLink(windows.UTF16PtrToString(ptr), v.document, user)
		}
	}
}

func (v *nativeControl) starting(a *wv.ICoreWebView2NavigationStartingEventArgs) {
	var ptr *uint16
	hr, _, _ := a.Vtbl.GetUri.Call(uintptr(unsafe.Pointer(a)), uintptr(unsafe.Pointer(&ptr)))
	if ptr != nil {
		defer windows.CoTaskMemFree(unsafe.Pointer(ptr))
	}
	if int32(hr) < 0 || ptr == nil || !isControlDocument(windows.UTF16PtrToString(ptr), v.document) {
		a.Vtbl.PutCancel.Call(uintptr(unsafe.Pointer(a)), 1)
	}
}

func isControlDocument(uri, document string) bool {
	base, _, _ := strings.Cut(uri, "#")
	return document != "" && base == document
}

func (v *nativeControl) release() {
	// Controller.Close unregisters every WebView2 event handler. Never do it
	// from the event itself or from a goroutine outside the owning apartment.
	if v.controller != nil {
		_ = v.controller.Close()
		v.controller.Vtbl.CallRelease(unsafe.Pointer(v.controller))
		v.controller = nil
	}
	if v.view != nil {
		v.view.Vtbl.CallRelease(unsafe.Pointer(v.view))
		v.view = nil
	}
}
