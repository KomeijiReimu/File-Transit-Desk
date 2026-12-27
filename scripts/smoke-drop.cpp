// Cross-process OLE drag source for the disposable Windows runner. Ask the
// Shell for the same IDataObject as Explorer; do not inject a DOM drop or
// bypass WebView2's native drop target. Only our test window may receive it.
#include <windows.h>
#include <shlobj.h>
#include <atomic>
#include <cstdio>
#include <cstdlib>
#include <cwchar>

static HWND target;
static POINT point;
static std::atomic_bool entered{false}, accepted{false}, dropping{false}, finished{false};
static ULONGLONG started;

static bool overControl(POINT p) {
    return GetAncestor(WindowFromPoint(p), GA_ROOT) == target;
}

static bool button(DWORD flags) {
    INPUT input = {};
    input.type = INPUT_MOUSE;
    input.mi.dwFlags = flags;
    return SendInput(1, &input, sizeof(input)) == 1;
}

// DoDragDrop owns the source STA's modal loop. A WM_TIMER on that thread
// cannot reliably drive the gesture (or its timeout). Keep COM entirely on
// the STA; only move and release the mouse from this runner input thread.
static DWORD WINAPI driveMouse(void *) {
    unsigned moves = 0;
    while (!finished && GetTickCount64() - started < 5000) {
        Sleep(40);
        // Some OLE versions first query the source only after input changes.
        if (finished) break;
        POINT p = {point.x + LONG(moves % 2), point.y};
        if (!overControl(p)) break;
        POINT actual;
        if (moves && accepted && GetCursorPos(&actual) && overControl(actual)) {
            dropping = true;
            break;
        }
        if (!SetCursorPos(p.x, p.y)) break;
        ++moves;
    }
    // The STA cannot do its cleanup while DoDragDrop still sees the button
    // pressed. Retry here on a transient SendInput failure, not on a drop.
    bool released = button(MOUSEEVENTF_LEFTUP);
    for (int retry = 0; !released && retry < 3; ++retry) {
        Sleep(30);
        released = button(MOUSEEVENTF_LEFTUP);
    }
    std::printf("Shell gesture entered=%d moves=%u accepted=%d dropping=%d released=%d\n",
                entered.load(), moves, accepted.load(), dropping.load(), released);
    std::fflush(stdout);
    return released ? 0 : 1;
}

class Source final : public IDropSource {
    ULONG refs = 1;
public:
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID iid, void **out) override {
        if (iid != IID_IUnknown && iid != IID_IDropSource) {
            *out = nullptr;
            return E_NOINTERFACE;
        }
        *out = static_cast<IDropSource *>(this);
        AddRef();
        return S_OK;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return ++refs; }
    ULONG STDMETHODCALLTYPE Release() override { return --refs; }
    HRESULT STDMETHODCALLTYPE QueryContinueDrag(BOOL escape, DWORD keys) override {
        entered = true;
        POINT p;
        if (escape || GetTickCount64() - started >= 5000) return DRAGDROP_S_CANCEL;
        if (keys & MK_LBUTTON) return S_OK;
        return dropping && accepted && GetCursorPos(&p) && overControl(p) ? DRAGDROP_S_DROP : DRAGDROP_S_CANCEL;
    }
    HRESULT STDMETHODCALLTYPE GiveFeedback(DWORD effect) override {
        entered = true;
        accepted = (effect & DROPEFFECT_COPY) != 0;
        return DRAGDROP_S_USEDEFAULTCURSORS;
    }
};

static int drag(const wchar_t *path) {
    PIDLIST_ABSOLUTE pidl = nullptr;
    if (FAILED(SHParseDisplayName(path, nullptr, &pidl, 0, nullptr))) return 4;
    IShellFolder *parent = nullptr;
    PCUITEMID_CHILD child;
    IDataObject *data = nullptr;
    if (SUCCEEDED(SHBindToParent(pidl, IID_PPV_ARGS(&parent), &child))) {
        parent->GetUIObjectOf(nullptr, 1, &child, IID_IDataObject, nullptr, reinterpret_cast<void **>(&data));
        parent->Release();
    }
    CoTaskMemFree(pidl);
    if (!data) return 5;
    // Press on our own tiny source window, never on an application button.
    HWND origin = CreateWindowExW(WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
        L"STATIC", L"", WS_POPUP | WS_VISIBLE | SS_NOTIFY, point.x - 32, point.y - 6,
        12, 12, nullptr, nullptr, GetModuleHandleW(nullptr), nullptr);
    POINT from = {point.x - 26, point.y};
    if (!origin || !SetWindowPos(origin, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE) ||
        !SetCursorPos(from.x, from.y) || WindowFromPoint(from) != origin ||
        (GetAsyncKeyState(VK_LBUTTON) & 0x8000) || !button(MOUSEEVENTF_LEFTDOWN)) {
        if (origin) DestroyWindow(origin);
        data->Release();
        return 7;
    }
    started = GetTickCount64();
    MSG msg;
    bool down = false;
    while (!down && GetTickCount64() - started < 1000) {
        if (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
            down = msg.message == WM_LBUTTONDOWN && msg.hwnd == origin;
            if (!down) DispatchMessageW(&msg);
        } else {
            MsgWaitForMultipleObjects(0, nullptr, FALSE, 20, QS_ALLINPUT);
        }
    }
    Source source;
    DWORD effect = DROPEFFECT_NONE;
    HANDLE driver = down ? CreateThread(nullptr, 0, driveMouse, nullptr, 0, nullptr) : nullptr;
    std::printf("Shell source down=%d driver=%d\n", down, driver != nullptr);
    std::fflush(stdout);
    HRESULT hr = driver ? DoDragDrop(data, &source, DROPEFFECT_COPY, &effect) : E_FAIL;
    finished = true;
    if (driver) {
        WaitForSingleObject(driver, INFINITE);
        CloseHandle(driver);
    }
    if (GetAsyncKeyState(VK_LBUTTON) & 0x8000) button(MOUSEEVENTF_LEFTUP);
    DestroyWindow(origin);
    data->Release();
    std::printf("Shell OLE drop hr=0x%08lx effect=%lu\n", static_cast<unsigned long>(hr), effect);
    return dropping && hr == DRAGDROP_S_DROP && effect == DROPEFFECT_COPY ? 0 : 6;
}

int wmain(int argc, wchar_t **argv) {
    if (argc != 6 || !std::getenv("GITHUB_ACTIONS") || !std::getenv("RUNNER_TEMP")) return 1;
    SetProcessDPIAware();
    target = reinterpret_cast<HWND>(wcstoull(argv[1], nullptr, 10));
    DWORD pid = 0;
    wchar_t name[64] = {};
    point = { _wtol(argv[3]), _wtol(argv[4]) };
    POINT previous;
    if (!GetWindowThreadProcessId(target, &pid) || pid != wcstoul(argv[2], nullptr, 10)) return 2;
    if (!GetClassNameW(target, name, 64) || wcscmp(name, L"FileTransitDeskControl")) return 8;
    if (!ClientToScreen(target, &point)) return 9;
    // Never press through an unrelated window, even during a z-order change.
    const auto deadline = GetTickCount64() + 1500;
    while (!overControl(point) && GetTickCount64() < deadline) Sleep(30);
    if (!overControl(point)) return 10;
    if (!GetCursorPos(&previous)) return 11;
    if (FAILED(OleInitialize(nullptr))) return 3;
    int result = drag(argv[5]);
    SetCursorPos(previous.x, previous.y);
    OleUninitialize();
    return result;
}
