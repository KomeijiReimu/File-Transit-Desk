// Cross-process OLE drag source for the disposable Windows runner. Ask the
// Shell for the same IDataObject as Explorer; do not inject a DOM drop or
// bypass WebView2's native drop target. Only our test window may receive it.
#include <windows.h>
#include <shlobj.h>
#include <cstdio>
#include <cstdlib>
#include <cwchar>

static HWND target;
static POINT point;
static bool accepted, released;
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

static void CALLBACK moveWithinTarget(HWND, UINT, UINT_PTR, DWORD) {
    if (released) return;
    static bool alternate;
    alternate = !alternate;
    POINT p = {point.x + alternate, point.y};
    if (!overControl(p) || GetTickCount64() - started >= 5000) accepted = false;
    else if (!accepted && SetCursorPos(p.x, p.y)) return;
    // OLE queries the source on button changes. Movement alone isn't enough.
    released = button(MOUSEEVENTF_LEFTUP);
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
        POINT p;
        if (escape || GetTickCount64() - started >= 5000) return DRAGDROP_S_CANCEL;
        if (keys & MK_LBUTTON) return S_OK;
        return released && accepted && GetCursorPos(&p) && overControl(p) ? DRAGDROP_S_DROP : DRAGDROP_S_CANCEL;
    }
    HRESULT STDMETHODCALLTYPE GiveFeedback(DWORD effect) override {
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
    if (!origin || !SetCursorPos(from.x, from.y) || WindowFromPoint(from) != origin ||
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
    UINT_PTR timer = down ? SetTimer(nullptr, 0, 40, moveWithinTarget) : 0;
    HRESULT hr = timer ? DoDragDrop(data, &source, DROPEFFECT_COPY, &effect) : E_FAIL;
    if (timer) KillTimer(nullptr, timer);
    if (!released) button(MOUSEEVENTF_LEFTUP);
    DestroyWindow(origin);
    data->Release();
    std::printf("Shell OLE drop down=%d released=%d hr=0x%08lx effect=%lu\n", down, released, static_cast<unsigned long>(hr), effect);
    return hr == DRAGDROP_S_DROP && effect == DROPEFFECT_COPY ? 0 : 6;
}

int wmain(int argc, wchar_t **argv) {
    if (argc != 6 || !std::getenv("GITHUB_ACTIONS") || !std::getenv("RUNNER_TEMP")) return 1;
    SetProcessDPIAware();
    target = reinterpret_cast<HWND>(wcstoull(argv[1], nullptr, 10));
    DWORD pid = 0;
    wchar_t name[64] = {};
    point = { _wtol(argv[3]), _wtol(argv[4]) };
    POINT previous;
    if (!GetWindowThreadProcessId(target, &pid) || pid != wcstoul(argv[2], nullptr, 10) ||
        !GetClassNameW(target, name, 64) || wcscmp(name, L"FileTransitDeskControl") ||
        !ClientToScreen(target, &point) || !overControl(point) || !GetCursorPos(&previous)) return 2;
    if (FAILED(OleInitialize(nullptr))) return 3;
    int result = drag(argv[5]);
    SetCursorPos(previous.x, previous.y);
    OleUninitialize();
    return result;
}
