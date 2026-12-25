//go:build windows

package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Without WebView2 use a fresh Edge app profile and an inherited anonymous
// pipe. Never send the launch link to ShellExecute, argv, a file or a TCP
// debugging port. The original process handle remains open until teardown.
type edgeWindow struct {
	cmd      *exec.Cmd
	profile  string
	process  windows.Handle
	hwnd     windows.HWND
	in, out  *os.File
	done     chan struct{}
	replies  chan edgeMessage
	writeMu  sync.Mutex
	seq      atomic.Uint32
	document atomic.Value
	session  string
}

type edgeMessage struct {
	ID      uint32          `json:"id"`
	Session string          `json:"sessionId"`
	Method  string          `json:"method"`
	Error   json.RawMessage `json:"error"`
	Result  struct {
		Targets   []struct{ Type, URL, TargetID string } `json:"targetInfos"`
		Session   string                                 `json:"sessionId"`
		ErrorText string                                 `json:"errorText"`
	} `json:"result"`
	Params struct {
		RequestID     string
		Name, Payload string
		Request       struct{ URL string }
	} `json:"params"`
}

func installedEdge() string {
	for _, folder := range []*windows.KNOWNFOLDERID{windows.FOLDERID_ProgramFilesX86, windows.FOLDERID_ProgramFiles, windows.FOLDERID_LocalAppData} {
		root, err := windows.KnownFolderPath(folder, 0)
		if err == nil && filepath.IsAbs(root) {
			exe := filepath.Join(root, "Microsoft", "Edge", "Application", "msedge.exe")
			if info, err := os.Stat(exe); err == nil && info.Mode().IsRegular() {
				return exe
			}
		}
	}
	return ""
}

func startEdgeWindow(private string) (controlWindow, error) {
	exe := installedEdge()
	if exe == "" {
		return nil, errControlWindow
	}
	profile, err := os.MkdirTemp(private, "Edge-")
	if err != nil {
		return nil, errControlWindow
	}
	e := &edgeWindow{profile: profile, done: make(chan struct{}), replies: make(chan edgeMessage, 1)}
	if !e.start(exe) || !e.attach() {
		e.stop()
		return nil, errControlWindow
	}
	return e, nil
}

func (e *edgeWindow) start(exe string) bool {
	read, write, err := os.Pipe()
	if err != nil {
		return false
	}
	defer read.Close()
	e.in = write
	reader, writer, err := os.Pipe()
	if err != nil {
		return false
	}
	defer writer.Close()
	e.out = reader
	handles := []syscall.Handle{syscall.Handle(read.Fd()), syscall.Handle(writer.Fd())}
	for _, h := range handles {
		if windows.SetHandleInformation(windows.Handle(h), windows.HANDLE_FLAG_INHERIT, windows.HANDLE_FLAG_INHERIT) != nil {
			return false
		}
	}
	e.cmd = exec.Command(exe, "--user-data-dir="+e.profile, "--app=about:blank", "--window-size=1080,760",
		"--no-first-run", "--no-default-browser-check", "--disable-background-mode", "--disable-extensions", "--disable-sync",
		"--remote-debugging-pipe", fmt.Sprintf("--remote-debugging-io-pipes=%d,%d", handles[0], handles[1]))
	e.cmd.SysProcAttr = &syscall.SysProcAttr{AdditionalInheritedHandles: handles}
	if e.cmd.Start() != nil {
		return false
	}
	e.process, err = windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(e.cmd.Process.Pid))
	if err != nil {
		return false
	}
	go e.read()
	return true
}

type edgeSearch struct {
	pid  uint32
	hwnd windows.HWND
}

var findEdgeWindow = windows.NewCallback(func(hwnd windows.HWND, search *edgeSearch) uintptr {
	var pid uint32
	if _, err := windows.GetWindowThreadProcessId(hwnd, &pid); err != nil || pid != search.pid {
		return 1
	}
	var name [64]uint16
	if _, err := windows.GetClassName(hwnd, &name[0], int32(len(name))); err != nil || windows.UTF16ToString(name[:]) != "Chrome_WidgetWin_1" {
		return 1
	}
	visible, _, _ := winUser.NewProc("IsWindowVisible").Call(uintptr(hwnd))
	owner, _, _ := winUser.NewProc("GetWindow").Call(uintptr(hwnd), 4) // GW_OWNER
	if visible != 0 && owner == 0 {
		if search.hwnd != 0 { // Ambiguous: never guess which window to control.
			search.hwnd = 0
			return 0
		}
		search.hwnd = hwnd
	}
	return 1
})

func (e *edgeWindow) attach() bool {
	deadline := time.Now().Add(12 * time.Second)
	for time.Now().Before(deadline) {
		search := edgeSearch{pid: uint32(e.cmd.Process.Pid)}
		_ = windows.EnumWindows(findEdgeWindow, unsafe.Pointer(&search))
		e.hwnd = search.hwnd
		if e.hwnd != 0 && e.alive() {
			reply, ok := e.call("Target.getTargets", nil)
			if !ok {
				return false
			}
			for _, target := range reply.Result.Targets {
				if target.Type != "page" || target.URL != "about:blank" {
					continue
				}
				reply, ok = e.call("Target.attachToTarget", map[string]any{"targetId": target.TargetID, "flatten": true})
				if !ok || reply.Result.Session == "" {
					return false
				}
				e.session = reply.Result.Session
				if _, ok = e.call("Fetch.enable", map[string]any{"patterns": []map[string]string{{"resourceType": "Document"}}}); !ok {
					return false
				}
				if _, ok = e.call("Page.addScriptToEvaluateOnNewDocument", map[string]string{"source": `Object.defineProperty(window,'open',{value:()=>null})`}); !ok {
					return false
				}
				// Keep the binding in a separate JavaScript world so the page cannot
				// call it directly or synthesize a trusted click.
				if _, ok = e.call("Runtime.enable", nil); !ok {
					return false
				}
				if _, ok = e.call("Runtime.addBinding", map[string]string{"name": "openExternal", "executionContextName": "FTD"}); !ok {
					return false
				}
				_, ok = e.call("Page.addScriptToEvaluateOnNewDocument", map[string]string{"worldName": "FTD", "source": `
document.addEventListener('click', event => {
  const link = event.target.closest?.('a[target]');
  if (!link) return;
  event.preventDefault();
  if (event.isTrusted && link.target === '_blank') openExternal(link.href);
}, true);`})
				return ok
			}
		}
		select {
		case <-e.done:
			return false
		case <-time.After(100 * time.Millisecond):
		}
	}
	return false
}

func (e *edgeWindow) alive() bool {
	select {
	case <-e.done:
		return false
	default:
	}
	var pid uint32
	_, err := windows.GetWindowThreadProcessId(e.hwnd, &pid)
	state, waitErr := windows.WaitForSingleObject(e.process, 0)
	return err == nil && pid == uint32(e.cmd.Process.Pid) && waitErr == nil && state == uint32(windows.WAIT_TIMEOUT)
}

func (e *edgeWindow) present(target string) error {
	if !e.alive() {
		return errControlWindow
	}
	if target != "" {
		document, _, _ := strings.Cut(target, "#")
		e.document.Store(strings.Clone(document))
		if _, ok := e.call("Page.navigate", map[string]string{"url": target}); !ok {
			return errControlWindow
		}
	}
	activateControl(uintptr(e.hwnd))
	return nil
}

func (e *edgeWindow) write(id uint32, session, method string, params any) bool {
	msg := map[string]any{"id": id, "method": method}
	if session != "" {
		msg["sessionId"] = session
	}
	if params != nil {
		msg["params"] = params
	}
	data, err := json.Marshal(msg)
	if err != nil {
		return false
	}
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	_, err = e.in.Write(append(data, 0))
	return err == nil
}

func (e *edgeWindow) call(method string, params any) (edgeMessage, bool) {
	id := e.seq.Add(1)
	if e.write(id, e.session, method, params) {
		select {
		case reply := <-e.replies:
			return reply, reply.ID == id && reply.Error == nil && reply.Result.ErrorText == ""
		case <-e.done:
		case <-time.After(5 * time.Second):
		}
	}
	return edgeMessage{}, false
}

func (e *edgeWindow) read() {
	defer close(e.done)
	r := bufio.NewReaderSize(e.out, 512<<10)
	for {
		data, err := r.ReadSlice(0)
		var m edgeMessage
		if err != nil || json.Unmarshal(data[:len(data)-1], &m) != nil {
			return
		}
		switch m.Method {
		case "Fetch.requestPaused":
			document, _ := e.document.Load().(string)
			params := map[string]string{"requestId": m.Params.RequestID}
			method := "Fetch.continueRequest"
			if !isControlDocument(m.Params.Request.URL, document) {
				method, params["errorReason"] = "Fetch.failRequest", "BlockedByClient"
			}
			// Reserve id 0 for fire-and-forget interception replies.
			if !e.write(0, m.Session, method, params) {
				return
			}
		case "Runtime.bindingCalled":
			if m.Params.Name == "openExternal" {
				document, _ := e.document.Load().(string)
				go openControlLink(m.Params.Payload, document, true)
			}
		case "Inspector.targetCrashed", "Target.detachedFromTarget":
			return
		case "":
			if m.ID != 0 {
				e.replies <- m
			}
		}
	}
}

func (e *edgeWindow) stop() {
	if e.cmd != nil && e.cmd.Process != nil {
		if e.process != 0 {
			if e.alive() {
				winUser.NewProc("PostMessageW").Call(uintptr(e.hwnd), 0x10, 0, 0) // WM_CLOSE
			}
			if state, _ := windows.WaitForSingleObject(e.process, 1500); state != windows.WAIT_OBJECT_0 {
				_ = e.cmd.Process.Kill()
			}
			windows.CloseHandle(e.process)
		} else {
			_ = e.cmd.Process.Kill()
		}
		_ = e.cmd.Wait()
	}
	if e.in != nil {
		e.in.Close()
	}
	if e.out != nil {
		e.out.Close()
	}
	_ = os.RemoveAll(e.profile) // only the unique MkdirTemp directory we created
}
