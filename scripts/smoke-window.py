"""Check the release HWNDs; --render is exclusively for the windows_smoke build."""

import argparse
import base64
from collections import Counter
from contextlib import nullcontext
import ctypes as C
from ctypes import wintypes as W
import hashlib
import io
import json
import os
from pathlib import Path
import re
import secrets
import shutil
from statistics import median
import subprocess
import sys
import tempfile
import time
import traceback
from uuid import UUID, uuid4

if not (sys.platform == 'win32' and os.getenv('GITHUB_ACTIONS') == 'true'
        and os.getenv('RUNNER_ENVIRONMENT') == 'github-hosted' and os.getenv('RUNNER_ARCH') == 'X64'):
    raise SystemExit('Requires a disposable GitHub-hosted Windows x64 runner.')

import psutil


user = C.WinDLL('user32', use_last_error=True)
callback = C.WINFUNCTYPE(W.BOOL, W.HWND, W.LPARAM)
user.EnumThreadWindows.argtypes = [W.DWORD, callback, W.LPARAM]
user.EnumChildWindows.argtypes = [W.HWND, callback, W.LPARAM]
user.GetWindowThreadProcessId.argtypes = [W.HWND, C.POINTER(W.DWORD)]
user.GetClassNameW.argtypes = [W.HWND, W.LPWSTR, C.c_int]
user.GetWindowLongW.argtypes = [W.HWND, C.c_int]
user.GetWindow.argtypes = [W.HWND, W.UINT]
user.GetWindow.restype = W.HWND
user.GetForegroundWindow.restype = W.HWND  # Compare only; never inspect another window.
user.GetDlgItem.argtypes = [W.HWND, C.c_int]
user.GetDlgItem.restype = W.HWND
user.GetClientRect.argtypes = [W.HWND, C.POINTER(W.RECT)]
user.GetWindowRect.argtypes = [W.HWND, C.POINTER(W.RECT)]
user.SetWindowPos.argtypes = [W.HWND, W.HWND, C.c_int, C.c_int, C.c_int, C.c_int, W.UINT]
user.PostMessageW.argtypes = [W.HWND, W.UINT, W.WPARAM, W.LPARAM]
user.SendMessageTimeoutW.argtypes = [W.HWND, W.UINT, W.WPARAM, W.LPARAM, W.UINT, W.UINT, C.c_void_p]
user.GetMenuItemID.argtypes = [W.HMENU, C.c_int]
user.GetMenuStringW.argtypes = [W.HMENU, W.UINT, W.LPWSTR, C.c_int, W.UINT]
user.GetMenuState.argtypes = [W.HMENU, W.UINT, W.UINT]
user.GetMenuState.restype = W.UINT
user.SetThreadDpiAwarenessContext.argtypes = [C.c_void_p]
user.SetThreadDpiAwarenessContext.restype = C.c_void_p
for fn in (user.GetDpiForWindow, user.IsIconic, user.IsZoomed, user.IsWindowVisible, user.IsWindow):
    fn.argtypes = [W.HWND]

WM_CLOSE = 0x10
WM_SYSCOMMAND, SC_MINIMIZE = 0x112, 0xF020
SC_MAXIMIZE, SC_RESTORE = 0xF030, 0xF120
TRAY_CLICK = (0x8001, 1, 0x202)  # windows_tray_windows.go: icon 1, WM_LBUTTONUP
TRAY_CONTEXT = (0x8001, 1, 0x205)  # WM_RBUTTONUP enters the production TrackPopupMenu loop


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def wait_for(proc, check, description, timeout=15, *, interval=0.1):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        require(proc.poll() is None, f'Owner exited during {description}.')
        result = check()
        if result:
            return result
        time.sleep(interval)
    raise SystemExit(f'Timed out: {description}.')


def owned(proc, hwnd):
    pid = W.DWORD()
    user.GetWindowThreadProcessId(hwnd, C.byref(pid))
    return pid.value == proc.pid and proc.poll() is None


def window_thread(proc, hwnd, label):
    pid = W.DWORD()
    thread = user.GetWindowThreadProcessId(hwnd, C.byref(pid))
    require(thread and pid.value == proc.pid and proc.poll() is None,
            f'Original {label} HWND destroyed or no longer owned by the app.')
    return thread


def windows(proc, expected=None):
    # Never traverse the desktop: restrict enumeration even of HWNDs to our threads.
    handles = set()

    @callback
    def collect(hwnd, _):
        handles.add(hwnd)
        return True

    for thread in psutil.Process(proc.pid).threads():
        user.EnumThreadWindows(thread.id, collect, 0)
    main, tray = [], []
    for hwnd in handles:
        if not owned(proc, hwnd) or user.GetWindow(hwnd, 4):  # GW_OWNER
            continue
        name = C.create_unicode_buffer(256)
        user.GetClassNameW(hwnd, name, len(name))
        style = user.GetWindowLongW(hwnd, -16)  # GWL_STYLE
        if name.value == 'FileTransitDeskControl':
            require(style & 0x00CF0000 == 0x00CF0000, 'Expected WS_OVERLAPPEDWINDOW.')
            main.append(hwnd)
        elif name.value == 'FileTransitDeskWindow' and not user.IsWindowVisible(hwnd):
            tray.append(hwnd)
    require(len(main) <= 1 and len(tray) <= 1, 'Duplicate control or tray windows.')
    if expected:
        # A thread-list snapshot is not atomic. Never rebind to a replacement
        # or accept a partial snapshot as proof of the original pair.
        for label, found, (hwnd, thread, cls) in zip(('control', 'tray'), (main, tray), expected):
            require(not found or found[0] == hwnd, f'Original {label} HWND replaced.')
            require(window_thread(proc, hwnd, label) == thread, f'Original {label} window thread changed.')
            name = C.create_unicode_buffer(64)
            require(user.GetClassNameW(hwnd, name, len(name)) and name.value == cls,
                    f'Original {label} window class changed.')
    if main and tray:
        return main[0], tray[0]


def post(proc, hwnd, message, w=0, l=0):
    require(owned(proc, hwnd) and user.PostMessageW(hwnd, message, w, l), 'Window message failed.')


class GuiThreadInfo(C.Structure):
    _fields_ = [('size', W.DWORD), ('flags', W.DWORD), ('active', W.HWND),
                ('otherWindows', W.HWND * 5), ('caret', W.RECT)]


def active_on_own_thread(proc, hwnd):
    pid = W.DWORD()
    thread = user.GetWindowThreadProcessId(hwnd, C.byref(pid))
    info = GuiThreadInfo(C.sizeof(GuiThreadInfo))
    # Never pass zero: that would inspect the foreground thread instead.
    require(thread and pid.value == proc.pid and user.GetGUIThreadInfo(thread, C.byref(info)),
            'Cannot verify control thread activation.')
    return info.active == hwnd


class Variant(C.Structure):
    # VARIANT on the x64 runner. Only VT_I4 values are used for child IDs and roles.
    _fields_ = [('vt', W.WORD), ('reserved', W.WORD * 3), ('value', W.LONG),
                ('padding', C.c_byte * 4), ('extra', C.c_uint64)]


def invoke_open_item(hwnd, still_current, result):
    # Windows SDK oleacc.h, IAccessibleVtbl (zero-based, including IDispatch):
    # 8=get_accChildCount, 9=get_accChild, 10=name, 13=role, 14=state, 25=default action.
    ole, acc, automation = (C.WinDLL(name) for name in ('ole32', 'oleacc', 'oleaut32'))
    ptr = C.c_void_p
    iid = C.create_string_buffer(UUID('618736e0-3c3d-11cf-810c-00aa00389b71').bytes_le)
    acc.AccessibleObjectFromWindow.argtypes = [W.HWND, W.DWORD, ptr, C.POINTER(ptr)]
    acc.WindowFromAccessibleObject.argtypes = [ptr, C.POINTER(W.HWND)]
    statuses = result['msaaHresults'] = {}

    def status(stage, hr):
        statuses[stage] = f'0x{hr & 0xffffffff:08X}'
        return hr

    require(C.sizeof(Variant) == 24 and Variant.value.offset == 8, 'Unexpected x64 VARIANT layout.')
    require(status('CoInitializeEx', ole.CoInitializeEx(None, 2)) in (0, 1), 'MSAA initialization failed.')
    popup, dispatch, item = ptr(), ptr(), ptr()
    self_id = Variant(vt=3, value=0)  # VT_I4, CHILDID_SELF
    first = Variant(vt=3, value=1)  # The first popup item is MSAA child 1, HMENU position 0.

    def method(obj, slot, *types):
        table = C.cast(obj, C.POINTER(C.POINTER(ptr)))[0]
        return C.WINFUNCTYPE(W.LONG, ptr, *types)(table[slot])

    def integer(obj, child, slot, stage):
        value = Variant()
        try:
            hr = status(stage, method(obj, slot, Variant, ptr)(obj, child, C.byref(value)))
            if hr != 0:
                return None
            require(value.vt == 3, f'Invalid MSAA {stage} result type.')
            return value.value
        finally:
            automation.VariantClear(C.byref(value))

    def verify_item(obj, child, source):
        role = integer(obj, child, 13, source + '.get_accRole')
        if role is None:
            return False
        require(role == 0x0C, 'Unexpected MSAA menu item role.')
        state = integer(obj, child, 14, source + '.get_accState')
        if state is None:
            return False
        require(not state & 0x18001, 'MSAA Open item unavailable, invisible or offscreen.')
        name = ptr()
        try:
            hr = status(source + '.get_accName', method(obj, 10, Variant, ptr)(obj, child, C.byref(name)))
            if hr != 0:
                return False
            require(name and C.wstring_at(name) == '打开控制中心', 'MSAA Open item name mismatch.')
            return True
        finally:
            if name:
                automation.SysFreeString(name)

    try:
        owner = W.HWND()
        hr = acc.AccessibleObjectFromWindow(hwnd, -4, iid, C.byref(popup))  # OBJID_CLIENT
        require(status('AccessibleObjectFromWindow', hr) == 0 and popup, 'Cannot resolve MSAA popup.')
        hr = acc.WindowFromAccessibleObject(popup, C.byref(owner))
        require(status('WindowFromAccessibleObject', hr) == 0 and owner.value == hwnd, 'MSAA popup owner mismatch.')
        require(integer(popup, self_id, 13, 'popup.get_accRole') == 0x0B, 'Cannot verify MSAA popup role.')

        # Simple elements have no IDispatch (get_accChild can return S_FALSE).
        # Try the numeric ID first. Only unsupported reads can lead to the full
        # object path; never retry an action or bypass an identity/state mismatch.
        target, child = popup, first
        result['msaaTarget'] = 'popup.child1'
        if not verify_item(target, child, 'child1'):
            hr = method(popup, 9, Variant, ptr)(popup, first, C.byref(dispatch))
            require(status('get_accChild', hr) == 0 and dispatch, 'Cannot resolve MSAA child dispatch.')
            hr = method(dispatch, 0, ptr, ptr)(dispatch, iid, C.byref(item))
            require(status('QueryInterface', hr) == 0 and item, 'Cannot resolve child IAccessible.')
            target, child = item, self_id
            result['msaaTarget'] = 'item.self'
            require(verify_item(target, child, 'item'), 'Cannot verify MSAA child properties.')
        result['msaaItemVerified'] = True
        require(still_current(), 'Popup changed before MSAA activation.')
        hr = method(target, 25, Variant)(target, child)  # IAccessible::accDoDefaultAction
        result['defaultActionHresult'] = hr
        require(status('accDoDefaultAction', hr) == 0, 'MSAA Open default action failed.')
    finally:
        for obj in (item, dispatch, popup):
            if obj:
                method(obj, 2)(obj)  # IUnknown::Release
        ole.CoUninitialize()


def open_from_tray_menu(proc, tray, result):
    # TrackPopupMenu(TPM_RETURNCMD) returns the selected ID to trayPopup. Drive
    # that loop, not WM_COMMAND, and never send input to the desktop or Explorer.
    pid = W.DWORD()
    thread = user.GetWindowThreadProcessId(tray, C.byref(pid))
    require(thread and pid.value == proc.pid, 'Cannot identify the tray thread.')

    def popup():
        handles = []

        @callback
        def collect(hwnd, _):
            handles.append(hwnd)
            return True

        require(user.EnumThreadWindows(thread, collect, 0) and tray in handles and owned(proc, tray),
                'Cannot verify the target tray thread on this desktop.')
        menus = []
        for hwnd in handles:
            name = C.create_unicode_buffer(32)
            if owned(proc, hwnd) and user.IsWindowVisible(hwnd):
                user.GetClassNameW(hwnd, name, len(name))
                if name.value == '#32768':
                    menus.append(hwnd)
        require(len(menus) <= 1, 'Ambiguous native tray menu.')
        return menus[0] if menus else None

    require(not popup(), 'Unexpected existing tray menu.')
    post(proc, tray, *TRAY_CONTEXT)
    try:
        hwnd = wait_for(proc, popup, 'visible native tray menu on the tray thread', timeout=5, interval=0.02)
        menu = C.c_size_t()
        require(user.SendMessageTimeoutW(hwnd, 0x01E1, 0, 0, 2, 1000, C.byref(menu)) and menu.value,
                'Cannot inspect native popup HMENU.')  # MN_GETHMENU
        by_position = 0x400  # MF_BYPOSITION
        text = C.create_unicode_buffer(64)
        require(user.GetMenuItemID(menu.value, 0) == 1
                and user.GetMenuStringW(menu.value, 0, text, len(text), by_position)
                and text.value == '打开控制中心', 'Unexpected first tray item; refusing selection.')

        # MF_HILITE is transient, not evidence of execution. Check enabled state
        # and bind the accessible default action to this exact popup instead.
        def still_current():
            current = C.c_size_t()
            return (popup() == hwnd and user.SendMessageTimeoutW(hwnd, 0x01E1, 0, 0, 2, 1000, C.byref(current))
                    and current.value == menu.value and user.GetMenuItemID(menu.value, 0) == 1
                    and not user.GetMenuState(menu.value, 0, by_position) & 3)

        result['nativeItemVerified'] = True
        require(still_current(), 'Tray menu changed or Open item disabled.')
        invoke_open_item(hwnd, still_current, result)
        wait_for(proc, lambda: not popup(), 'native menu dismissal', timeout=5, interval=0.02)
        result['dismissed'] = True
    except BaseException:
        if owned(proc, tray):
            user.SendMessageTimeoutW(tray, 0x1F, 0, 0, 2, 500, None)  # WM_CANCELMODE; outer finally reaps owner
        raise


def listeners(process):
    return [c.laddr for c in process.net_connections(kind='tcp') if c.status == psutil.CONN_LISTEN]


def control_origin(proc):
    addresses = listeners(psutil.Process(proc.pid))
    require(len(addresses) == 1 and addresses[0].ip == '127.0.0.1', 'Expected only loopback control.')
    return f'http://127.0.0.1:{addresses[0].port}'


def release_surface(proc, main, profile):
    # Check the live native child, not a screen capture that might leak profile paths.
    require(not any(profile.rglob('DevToolsActivePort')), 'Release build exposed a debug endpoint.')
    hosts = [p for p in psutil.Process(proc.pid).children() if p.name().lower() == 'msedgewebview2.exe']
    require(not any(listeners(host) for host in hosts), 'Unexpected release WebView2 listener.')
    if not hosts or not profile.is_dir():
        return False
    webview_pids = {host.pid for host in hosts}
    children = []

    @callback
    def collect(hwnd, _):
        children.append(hwnd)
        return True

    if not owned(proc, main):
        return False
    user.EnumChildWindows(main, collect, 0)
    client, surface = W.RECT(), W.RECT()
    if not user.GetClientRect(main, C.byref(client)) or min(client.right, client.bottom) <= 0:
        return False
    for hwnd in children:
        pid = W.DWORD()
        user.GetWindowThreadProcessId(hwnd, C.byref(pid))
        if not user.IsWindowVisible(hwnd):
            continue
        # A full-size native host child alone is not a WebView2 surface.
        if pid.value == proc.pid:
            name = C.create_unicode_buffer(128)
            user.GetClassNameW(hwnd, name, len(name))
            if not name.value.startswith(('Chrome_WidgetWin_', 'Chrome_RenderWidgetHostHWND')):
                continue
        elif pid.value not in webview_pids:
            continue
        if (user.GetWindowRect(hwnd, C.byref(surface))
                and abs(surface.right - surface.left - client.right) <= 3
                and abs(surface.bottom - surface.top - client.bottom) <= 3
                and user.SendMessageTimeoutW(hwnd, 0, 0, 0, 2, 2000, None)):
            return 'host Chromium child' if pid.value == proc.pid else 'WebView2 process child'
    return False


def webview_endpoint(proc, profile, read_errors):
    # Use only the fresh profile's random port, never scan ports or attach to a browser.
    for marker in profile.rglob('DevToolsActivePort'):
        try:
            lines = marker.read_text(encoding='ascii').splitlines()
        except (FileNotFoundError, PermissionError) as error:
            # Discovery can precede readable publication. Recheck this same
            # profile on the next poll; persistent failures still time out.
            read_errors[type(error).__name__] += 1
            return None
        if len(lines) < 2:
            continue
        port, path = lines[:2]
        require(port.isdigit() and re.fullmatch(r'/devtools/browser/[\w-]+', path), 'Invalid endpoint.')
        for child in psutil.Process(proc.pid).children():
            try:
                if child.name().lower() != 'msedgewebview2.exe':
                    continue
                for address in listeners(child):
                    if address.port == int(port):
                        require(address.ip == '127.0.0.1', 'WebView2 debugging must be loopback-only.')
                        return f'ws://127.0.0.1:{port}{path}'
            except psutil.NoSuchProcess:
                continue


# Return only bounded display metadata and redaction boxes, never DOM text, URLs or storage.
MEASURE = r'''async button => {
    await document.fonts.ready;
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
    // Let short theme/layout transitions settle without stopping the ambient motion.
    await Promise.allSettled(document.getAnimations()
        .filter(a => a.playState === 'running' && a.effect?.getComputedTiming().endTime <= 1000)
        .map(a => a.finished));
    const root = document.documentElement, boxes = [];
    // Only the two decorative layers of LiquidRing.vue can remain unmasked.
    const lens = document.querySelector('.hd-access > .hd-showcase > .ft-optics[aria-hidden="true"] > .lens');
    const ring = lens?.querySelector(':scope > canvas.surface');
    const spill = lens?.querySelector(':scope > canvas.spill[width="20"][height="20"]');
    const hide = node => {
        if (node === ring || node === spill) return;
        const {left, top, right, bottom} = node.getBoundingClientRect();
        boxes.push([left, top, right, bottom]);
    };
    document.querySelectorAll(`select, input, textarea, canvas, img[src^="data:"], img[alt*="二维码"],
        [role=alert], [role=dialog], dialog, [data-testid=host-address], [data-testid=host-resource],
        [data-testid=host-import], [data-testid=host-transfer]`).forEach(hide);
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
        const text = walker.currentNode;
        if (/[\\/]|(?:\d+\.){3}\d+|[\w-]{20,}|key=|bearer /i.test(text.data)) hide(text.parentElement);
    }
    // Compare CSS pixels with the usable viewport (excluding scrollbars), before any trial scroll.
    const rect = button?.getBoundingClientRect();
    const firstScreen = {
        viewportCss: [root.clientWidth, root.clientHeight], scrollCss: [scrollX, scrollY],
        buttonCss: rect ? {left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom} : null,
        fullyVisible: !!rect && button.isConnected && button.checkVisibility({opacityProperty: true, visibilityProperty: true}) &&
            scrollX === 0 && scrollY === 0 && rect.width > 0 && rect.height > 0 &&
            rect.left >= 0 && rect.top >= 0 && rect.right <= root.clientWidth && rect.bottom <= root.clientHeight
    };
    return {width: innerWidth, height: innerHeight, dpr: devicePixelRatio, boxes, firstScreen,
            theme: ['light', 'dark'].includes(root.dataset.theme) ? root.dataset.theme : null,
            ringVisible: !!ring?.checkVisibility() && !ring.parentElement.classList.contains('fallback'),
            overflow: root.scrollWidth - root.clientWidth,
            ready: document.visibilityState === 'visible' && !!button && !button.disabled &&
                   button.getAttribute('aria-disabled') !== 'true' &&
                   !document.querySelector('[role=alert],img[alt*="二维码"]')};
}'''


def start_button(page):
    sharing = page.get_by_role('region', name='局域网共享', exact=True)
    return sharing.get_by_role('button', name='开启共享', exact=True)


BUTTON_HIT = '''button => {
    if (!button.isConnected || document.visibilityState !== 'visible' ||
        !button.checkVisibility({opacityProperty: true, visibilityProperty: true}) ||
        button.matches(':disabled, [aria-disabled="true"]') ||
        document.querySelector('dialog[open], [role=alert], [data-testid=host-address]')) return false;
    const r = button.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return r.width > 0 && r.height > 0 && button.contains(hit);
}'''


def probe_start_button(button):
    # Trial checks stability and pointer actionability without dispatching a click.
    before = time.perf_counter_ns()
    button.click(trial=True, timeout=5000)
    returned = time.perf_counter_ns()
    require(button.evaluate(BUTTON_HIT, timeout=5000), 'Start sharing button is not actionable in the visible WebView2.')
    return before, returned, time.perf_counter_ns()


def record(output, evidence, label, dimensions):
    dimensions['scaleSource'] = ('WebView2 emulated DPR and viewport' if label.startswith('emulated-')
                                 else 'Windows native window DPI')
    evidence['webview2'][label] = dimensions
    (output / 'scales.json').write_text(json.dumps(evidence, indent=2), encoding='utf-8')


def capture(page, session, output, evidence, label, expected=None):
    from PIL import Image, ImageDraw, ImageStat
    from playwright.sync_api import TimeoutError as PlaywrightTimeout

    print(f'Checking WebView2: {label}', flush=True)
    button = start_button(page)
    try:
        button.wait_for(state='visible', timeout=15000)
    except PlaywrightTimeout:
        # Still capture a redacted standby/error screen; ready must fail below.
        button = None
    require(re.fullmatch(r'http://127\.0\.0\.1:\d+/control(?:\?reopen=\d+)?', page.url),
            'Refusing capture of an unexpected document or launch fragment.')
    page.evaluate("window.scrollTo({left: 0, top: 0, behavior: 'instant'})")
    metrics = button.evaluate(MEASURE) if button else page.evaluate(MEASURE, None)
    w, h, dpr = metrics['width'], metrics['height'], metrics['dpr']
    data = session.send('Page.captureScreenshot', {'format': 'png', 'fromSurface': True})
    image = Image.open(io.BytesIO(base64.b64decode(data['data']))).convert('RGB')
    require(abs(image.width - w*dpr) <= 2 and abs(image.height - h*dpr) <= 2, 'Unexpected screenshot size.')
    contrast = ImageStat.Stat(image.convert('L')).stddev[0]
    draw = ImageDraw.Draw(image)
    for left, top, right, bottom in metrics.pop('boxes'):
        draw.rectangle((left*dpr-3, top*dpr-3, right*dpr+3, bottom*dpr+3), fill='#737373')
    # Persist only redacted images, including on subsequent layout or hit-test failures.
    image.save(output / f'{label}.png')
    metrics['pixels'] = image.size
    ready = metrics.pop('ready')
    record(output, evidence, label, metrics)
    require(metrics['firstScreen']['fullyVisible'], f'{label}: start button not fully visible on the first screen.')
    require(contrast > 8, 'Blank WebView2 surface.')
    if label.startswith('theme-'):
        require(metrics['ringVisible'] and label == 'theme-' + str(metrics['theme']),
                'Theme or decorative canvas missing at capture time.')
        metrics['meanLuma'] = round(ImageStat.Stat(image.convert('L')).mean[0], 2)
    require(ready and metrics['overflow'] <= 1, 'Control not ready or horizontal overflow.')
    if expected:
        require((w, h, dpr) == expected, 'WebView2 did not apply the requested scale and viewport.')
    require(page.get_by_test_id('host-import').count() == 1, 'Missing file import control.')
    require(not page.get_by_test_id('host-address').is_visible() and not page.get_by_role('dialog').count(),
            'Expected the stopped home screen without a dialog.')
    for name in ('设置', '添加共享内容', '传输', '退出程序'):
        require(page.get_by_role('button', name=name, exact=True).is_visible(), 'Missing home screen action.')
    require(page.get_by_role('group', name='外观', exact=True).is_visible(), 'Missing appearance controls.')
    probe_start_button(button)
    page.evaluate('window.scrollTo(0, 0)')
    return metrics


def select_theme(page, name, preference):
    group = page.get_by_role('group', name='外观', exact=True)
    group.get_by_role('button', name=name, exact=True).click(timeout=5000)
    group.get_by_role('button', name=name, exact=True, pressed=True).wait_for(state='visible', timeout=5000)
    require(group.get_attribute('data-preference') == preference and group.get_by_role('button', pressed=True).count() == 1,
            'Theme switch did not select exactly one preference.')
    actual = preference
    if preference == 'auto':
        actual = 'dark' if page.evaluate("matchMedia('(prefers-color-scheme: dark)').matches") else 'light'
    page.locator(f'html[data-theme="{actual}"]').wait_for(state='attached', timeout=5000)


def connect_renderer(proc, profile, playwright, origin, evidence):
    read_errors = Counter()
    try:
        endpoint = wait_for(proc, lambda: webview_endpoint(proc, profile, read_errors), 'owned WebView2 endpoint', 45)
    finally:
        if read_errors:
            print('WebView2 marker read errors:', json.dumps(read_errors), flush=True)
    browser = playwright.chromium.connect_over_cdp(endpoint, timeout=15000)
    url = re.compile(re.escape(origin) + r'/control(?:\?reopen=\d+)?$')

    def embedded_page():
        pages = [p for c in browser.contexts for p in c.pages]
        require(len(pages) <= 1, 'Multiple embedded pages.')
        if pages:
            return pages[0]
        browser.contexts[0].wait_for_event('page', timeout=15000)

    page = wait_for(proc, embedded_page, 'embedded page', 20)
    page.wait_for_url(url, timeout=20000)
    session = page.context.new_cdp_session(page)

    def render(output, label, expected=None):
        require(embedded_page() == page, 'Embedded page replaced.')
        page.wait_for_url(url, timeout=10000)
        if expected:
            width, height, ratio = expected
            session.send('Emulation.setDeviceMetricsOverride', {
                'mobile': False, 'width': width, 'height': height, 'deviceScaleFactor': ratio,
            })
        try:
            return capture(page, session, output, evidence, label, expected)
        finally:
            if expected:
                session.send('Emulation.clearDeviceMetricsOverride')

    return page, render


def quit_from_tray(proc, pair):
    # WM_CLOSE on the hidden tray owner calls quit(), not the main window's hide path.
    post(proc, pair[1], WM_CLOSE)
    require(proc.wait(timeout=20) == 0, 'Tray quit failed.')
    require(not any(user.IsWindow(hwnd) for hwnd in pair), 'Window survived tray quit.')


def check_no_auth_setup(page):
    require(not page.locator('input[type=password]:visible').count()
            and not page.get_by_role('radiogroup', name='访问方式', exact=True).count()
            and not page.get_by_role('radio', name=re.compile('^(无需密码|访问密码|账号登录)$')).count()
            and not page.get_by_role('textbox', name='管理员账号', exact=True).count(),
            'Unexpected account or password setup.')


def capture_first_location(page, origin, dialog, output, evidence):
    # Only this fresh, isolated setup dialog. Never export storage paths or a
    # surrounding desktop; first-run.png separately records the resulting home.
    paths = dialog.locator('.hd-choice span > small')
    require(page.url == origin + '/control' and paths.count() == 2
            and not dialog.locator('textarea, [role=alert], input:not([type=radio])').count(),
            'Unexpected content on first storage selection.')
    page.wait_for_function('''() => document.fonts.status === 'loaded' &&
        document.querySelector('dialog[open]')?.getAnimations().every(a => a.playState !== 'running')''',
                           timeout=5000)
    proceed = dialog.get_by_role('button', name='继续', exact=True)
    require(proceed.evaluate(r'''button => {
        const panel = button.closest('dialog');
        const copy = panel.cloneNode(true);
        copy.querySelectorAll('.hd-choice span > small').forEach(node => node.remove());
        if (/[\\/]|key=|bearer /i.test(copy.textContent)) return false;
        const r = button.getBoundingClientRect();
        return panel.scrollTop === 0 && panel.scrollWidth <= panel.clientWidth + 1 &&
            r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight && !button.disabled &&
            button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }'''), 'Unexpected first-screen text or layout on storage selection.')
    save_masked_dialog(dialog, '.hd-choice span > small', 2, output / 'first-location.png')
    evidence['firstLocation'] = {'portableSelected': True, 'pathsMasked': 2,
                                 'maskPixelsVerified': True, 'continueHit': True}


def save_masked_dialog(dialog, selector, count, destination):
    from PIL import Image, ImageDraw

    # Playwright's overlay mask can sit *behind* a modal dialog in WebView2.
    # Keep the original layout, but never write the unredacted frame to disk.
    def geometry():
        return dialog.evaluate('''(panel, selector) => {
            const box = panel.getBoundingClientRect();
            const paths = [...panel.querySelectorAll(selector)].map(node => {
                const r = node.getBoundingClientRect();
                return [Math.floor(r.left - box.left) - 2, Math.floor(r.top - box.top) - 2,
                        Math.ceil(r.right - box.left) + 2, Math.ceil(r.bottom - box.top) + 2];
            });
            return [box.width, box.height, paths];
        }''', selector)

    width, height, boxes = geometry()
    frame = dialog.screenshot(animations='disabled', scale='css', timeout=5000,
                              style='dialog[open] ' + selector + ' { visibility: hidden !important; }')
    image = Image.open(io.BytesIO(frame)).convert('RGB')
    require(geometry() == [width, height, boxes] and abs(image.width - width) <= 2
            and abs(image.height - height) <= 2 and len(boxes) == count
            and all(a[3] < b[1] for a, b in zip(boxes, boxes[1:])), 'Dialog moved during capture.')
    draw = ImageDraw.Draw(image)
    for left, top, right, bottom in boxes:
        require(0 <= left < right <= image.width and 0 <= top < bottom <= image.height
                and right - left >= 40 and bottom - top >= 12, 'Invalid storage path rectangle.')
        draw.rectangle((left, top, right - 1, bottom - 1), fill='#737373')
    redacted = io.BytesIO()
    image.save(redacted, format='PNG')
    with Image.open(redacted) as saved:
        require(all(saved.crop(box).getextrema() == ((115, 115),) * 3 for box in boxes),
                'Storage paths not fully masked.')
    destination.write_bytes(redacted.getvalue())
    return boxes


def check_storage_move(page, origin, source, destination, marker, evidence):
    # Drive the normal settings dialog, not the headless upgrade API. No shared listener.
    result = evidence['storageMove'] = {}
    inbox = source / 'desk-inbox'
    require(inbox.resolve(strict=True) == inbox and not any(inbox.iterdir()), 'Expected an empty portable inbox.')
    item = inbox / f'move-{uuid4().hex}.txt'
    payload = b'Portable inbox before relocation.\n'
    with item.open('xb') as handle:
        handle.write(payload)
    page.get_by_role('button', name='设置', exact=True).click(timeout=5000)
    settings = page.get_by_role('dialog', name='设置', exact=True)
    limits = settings.get_by_role('button', name='上传限制', exact=True)
    location = settings.get_by_role('button', name='数据位置', exact=True)
    move = settings.get_by_role('button', name='迁移数据', exact=True)
    field = settings.get_by_role('spinbutton', name='单个文件大小（MB）', exact=True)
    limits.click(timeout=5000)
    previous = field.input_value(timeout=5000)
    require(int(previous) > 1, 'Unexpected single file limit.')
    field.fill('1')
    location.click(timeout=5000)
    require(move.is_disabled() and Path(settings.locator('p.hd-path').inner_text()) == source,
            'Migration available with an unsaved draft or unexpected source.')
    limits.click()
    require(field.input_value() == '1', 'Settings draft was lost.')
    field.fill(previous)
    location.click()
    require(move.is_enabled(), 'Migration unavailable after reverting a draft.')
    result['draftProtected'] = True
    limits.click()
    field.fill('1')
    settings.get_by_role('button', name='保存设置', exact=True).click(timeout=5000)
    settings.wait_for(state='hidden', timeout=15000)
    page.get_by_role('button', name='设置', exact=True).click(timeout=5000)
    location.click(timeout=5000)
    move.click(timeout=5000)
    dialog = page.get_by_role('dialog', name='迁移数据', exact=True)
    path = dialog.get_by_role('textbox', name='数据文件夹', exact=True)
    submit = dialog.get_by_role('button', name='复制并迁移', exact=True)
    occupied = destination.with_name('occupied')
    occupied.mkdir()
    (occupied / 'keep').write_bytes(payload)
    destination.mkdir()
    require(not any(destination.iterdir()), 'Expected an empty migration destination.')
    original = marker.read_bytes()
    for target in (occupied, destination):
        path.fill(str(target), timeout=5000)
        with page.expect_response(lambda r: r.url == origin + '/control/api/storage' and r.request.method == 'POST',
                                  timeout=15000) as response:
            submit.click(timeout=5000)
        reply = response.value
        require(reply.request.post_data_json == {'path': str(target), 'migrate': True}, 'Wrong migration request.')
        if target == occupied:
            dialog.get_by_role('alert').filter(has_text='请选择空文件夹').wait_for(timeout=5000)
            require(reply.status == 409 and marker.read_bytes() == original and (occupied / 'keep').read_bytes() == payload
                    and not (occupied / 'private').exists() and item.read_bytes() == payload, 'Occupied folder changed.')
            result['occupiedRejected'] = True
        else:
            require(reply.status == 200 and reply.json().get('ok') is True, 'Storage migration not acknowledged.')
    dialog.wait_for(state='hidden', timeout=15000)
    start_button(page).wait_for(state='visible', timeout=15000)
    copied = destination / 'desk-inbox' / item.name
    require(item.read_bytes() == copied.read_bytes() == payload and not item.samefile(copied), 'Inbox copy mismatch.')
    result.update(inboxCopied=True, sourceRetained=True)
    return item.name


def check_migrated_restart(page, data, filename, evidence):
    page.get_by_role('button', name='设置', exact=True).click(timeout=5000)
    settings = page.get_by_role('dialog', name='设置', exact=True)
    settings.get_by_role('button', name='数据位置', exact=True).click(timeout=5000)
    require(Path(settings.locator('p.hd-path').inner_text()) == data, 'Unexpected data folder after restart.')
    settings.get_by_role('button', name='上传限制', exact=True).click()
    require(settings.get_by_role('spinbutton', name='单个文件大小（MB）', exact=True).input_value() == '1',
            'Saved upload limit missing after migration.')
    settings.get_by_role('button', name='取消', exact=True).click()
    page.get_by_role('group', name='文件与传输', exact=True).get_by_role('button', name='收件箱', exact=True).click()
    dialog = page.get_by_role('dialog', name='收件箱', exact=True)
    dialog.get_by_role('listitem').get_by_text(filename, exact=True).wait_for(timeout=5000)
    require(Path(dialog.locator('p.hd-path').inner_text()) == data / 'desk-inbox', 'Still using previous inbox.')
    dialog.get_by_role('button', name='关闭', exact=True).click()
    evidence['storageMove'].update(coldRestart=True, settingsRetained=True, newInboxRow=True)


def exercise_first_run(exe, root, output, playwright, evidence):
    # Never let discovery use the staged binary's directory or the runner's real profile.
    install, roaming, local, scratch = (root / name for name in ('install', 'roaming', 'local', 'temp'))
    for folder in (install, roaming, local, scratch):
        folder.mkdir(parents=True)
    copy = shutil.copyfile(exe, install / 'FileTransitDesk.exe')
    env = dict(os.environ, APPDATA=str(roaming), LOCALAPPDATA=str(local), TEMP=str(scratch),
               TMP=str(scratch), TMPDIR=str(scratch))
    data = install / 'data'
    marker = install / '.file-transit-desk.json'
    remembered = None
    moved = root / '迁移 资料'
    for label in ('first-run', 'portable-restart', 'migrated-restart'):
        first = label == 'first-run'
        migrated = label == 'migrated-restart'
        active = moved if migrated else data
        print(f'Checking without -data: {label}', flush=True)
        proc = subprocess.Popen([copy], cwd=install, env=env, stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            pair = wait_for(proc, lambda: windows(proc), 'portable control and tray HWNDs', 45)
            wait_for(proc, lambda: user.IsWindowVisible(pair[0]), 'portable control visible', 30)
            origin = control_origin(proc)
            if first:
                profiles = list(scratch.glob('ftd-setup-*/private/WebView2'))
                require(len(profiles) == 1 and profiles[0].resolve().is_relative_to(scratch),
                        'Expected one isolated setup profile.')
                profile = profiles[0]
            else:
                profile = active / 'private' / 'WebView2'
            page, render = connect_renderer(proc, profile, playwright, origin, evidence)
            if first:
                dialog = page.get_by_role('dialog', name='选择数据位置', exact=True)
                dialog.wait_for(state='visible', timeout=15000)
                portable = dialog.get_by_role('radio', name='程序所在目录', exact=True)
                require(portable.is_checked() and not marker.exists() and not data.exists(),
                        'First launch did not default to a fresh portable location.')
                # Verify the proposed destination before allowing the only write action.
                require(Path(portable.locator('..').locator('small').inner_text()) == data,
                        'Portable destination is not next to the isolated executable.')
                check_no_auth_setup(page)
                capture_first_location(page, origin, dialog, output, evidence)
                dialog.get_by_role('button', name='继续', exact=True).click(timeout=5000)
                dialog.wait_for(state='hidden', timeout=15000)
            # On cold restart do not dismiss anything. The saved location must open directly.
            render(output, label)
            check_no_auth_setup(page)
            require(page.get_by_role('status').filter(has_text='未开启').is_visible()
                    and control_origin(proc) == origin and windows(proc) == pair,
                    'Expected a stopped home screen on the original control HWND.')
            saved = json.loads(marker.read_text(encoding='utf-8'))
            location = json.loads((active / 'private' / '.storage.json').read_text(encoding='utf-8'))
            require(Path(saved['path']) == (moved if migrated else Path('data')) and Path(location['path']) == active
                    and saved['id'] == location['id'] and re.fullmatch('[0-9a-f]{32}', saved['id'])
                    and (first or remembered == saved), 'Data location was not preserved.')
            remembered = saved
            if label == 'portable-restart':
                filename = check_storage_move(page, origin, data, moved, marker, evidence)
                remembered = json.loads(marker.read_text(encoding='utf-8'))
                require(Path(remembered['path']) == moved and remembered['id'] != saved['id']
                        and windows(proc) == pair and control_origin(proc) == origin, 'Unexpected migration identity.')
            if migrated:
                check_migrated_restart(page, moved, filename, evidence)
            quit_from_tray(proc, pair)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            (output / 'scales.json').write_text(json.dumps(evidence, indent=2), encoding='utf-8')
    print('Storage move:', json.dumps(evidence['storageMove']), flush=True)
    print('Portable default, stopped home without account setup and remembered cold restart passed.')


WATCH_SETTINGS = '''button => {
    const p = {};
    button.addEventListener('click', event => {
        if (!event.isTrusted) return;
        p.click = performance.now();
        p.focused = document.hasFocus();
        function inspect() {
            const heading = document.querySelector('dialog.hd-settings[open] header h2');
            if (document.visibilityState === 'visible' && heading?.textContent === '设置' &&
                heading.checkVisibility({opacityProperty: true, visibilityProperty: true})) {
                const r = heading.getBoundingClientRect();
                if (heading.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2))) {
                    p.dialog = performance.now();
                    return;
                }
            }
            if (performance.now() - p.click < 3000) requestAnimationFrame(inspect);
        }
        requestAnimationFrame(inspect);
    }, {capture: true, once: true});
    return p;
}'''


def measure_settings_clicks(proc, pair, state, page, output, evidence):
    main, tray = pair
    report = evidence['settingsClicks']
    report.update(status='incomplete', pairs=[], measurement=(
        'CDP clicks, not physical system input. Status complete means only that three pairs were collected. '
        'foregroundCDP requires foreground before click and after dialog plus document focus at click; otherwise foreground is unconfirmed. '
        'Warm: before tray post; stable: before center probe. To trusted click handler and first rAF '
        'with visible hit-tested dialog heading, not display paint. Includes driver overhead; '
        'host/browser clock alignment estimated by midpoint, half RTT reported per observation.'))
    unexpected = []

    def observe(request):
        if request.is_navigation_request() or request.method not in ('GET', 'HEAD', 'OPTIONS'):
            unexpected.append(True)

    page.on('request', observe)
    try:
        settings = page.get_by_role('button', name='设置', exact=True).element_handle(timeout=3000)
        dialog = page.get_by_role('dialog', name='设置', exact=True)
        center = '''button => {
            if (!(''' + BUTTON_HIT + ''')(button)) return null;
            const r = button.getBoundingClientRect();
            return [r.x + r.width/2, r.y + r.height/2];
        }'''
        for _ in range(3):
            samples = {}
            report['pairs'].append(samples)
            for mode in ('warm', 'stable'):
                sample = samples[mode] = {'stage': 'prepare', 'foregroundCDP': False}
                require(state('visible') and settings.evaluate(center), 'Settings button unavailable before sampling.')
                probe = settings.evaluate_handle(WATCH_SETTINGS)
                if mode == 'warm':
                    post(proc, main, WM_CLOSE)
                    wait_for(proc, lambda: state('hidden'), 'hide before settings click', timeout=3)
                else:
                    time.sleep(0.25)  # Let cancellation settle outside the stable observation.
                sample['stage'] = 'center'
                started = time.perf_counter_ns()
                if mode == 'warm':
                    post(proc, tray, *TRAY_CLICK)
                point = wait_for(proc, lambda: user.IsWindowVisible(main) and not user.IsIconic(main)
                                 and settings.evaluate(center), 'settings center hit', timeout=3, interval=0.005)
                sample.update(stage='click', foregroundBeforeClick=user.GetForegroundWindow() == main)
                page.mouse.click(*point)
                require(probe.evaluate('p => p.click !== undefined'), 'No trusted settings click observed.')
                sample.update(stage='dialog', trusted=True)
                page.wait_for_function('p => !!p.dialog', arg=probe, timeout=3500)
                # Synchronize after the event so neither calibration nor driver return latency
                # is counted as time spent waiting for the click or the dialog.
                before = time.perf_counter_ns()
                times = probe.evaluate('p => ({...p, now: performance.now()})')
                after = time.perf_counter_ns()
                offset = ((before - started) + (after - before) / 2) / 1e6 - times['now']
                sample.update(stage='cancel', foregroundAfterDialog=user.GetForegroundWindow() == main,
                              documentFocusedAtClick=times['focused'], clockHalfRttMs=round((after - before) / 2e6, 3),
                              trustedClickMs=round(offset + times['click'], 3), dialogVisibleMs=round(offset + times['dialog'], 3),
                              clickToDialogMs=round(times['dialog'] - times['click'], 3))
                sample['foregroundCDP'] = (sample['foregroundBeforeClick'] and sample['foregroundAfterDialog']
                                           and sample['documentFocusedAtClick'])
                probe.dispose()
                dialog.get_by_role('button', name='取消', exact=True).click(timeout=3000)
                dialog.wait_for(state='detached', timeout=3000)
                require(state('visible') and settings.evaluate(center) and start_button(page).evaluate(BUTTON_HIT, timeout=3000)
                        and not unexpected, 'Settings cancellation did not preserve the stopped control page.')
                sample['stage'] = 'complete'
        settings.dispose()
        report['status'] = 'complete'
    except (Exception, SystemExit) as exc:
        # Defer only this additional observation's failure until the independent
        # profiles finish. Never print Playwright errors containing page details.
        report.update(status='failed', errorType=type(exc).__name__)
    finally:
        page.remove_listener('request', observe)
        (output / 'scales.json').write_text(json.dumps(evidence, indent=2), encoding='utf-8')
        print('Settings clicks:', json.dumps(report), flush=True)


def opening_notice(proc, main, startup):
    # Only inspect the app's dedicated static. The controller can take over
    # between any two samples; never record arbitrary window or page text.
    child = user.GetDlgItem(main, 0x4654)
    if not child:
        return False
    if startup['noticeVerified']:
        return True
    name = C.create_unicode_buffer(32)
    rect = W.RECT()
    label = C.create_unicode_buffer(64)
    if (owned(proc, child) and user.GetClassNameW(child, name, len(name))
            and name.value.lower() == 'static' and user.IsWindowVisible(child)
            and user.GetWindowRect(child, C.byref(rect)) and rect.right > rect.left and rect.bottom > rect.top
            and user.SendMessageTimeoutW(child, 0x000D, len(label), C.addressof(label), 2, 200, None)
            and user.GetDlgItem(main, 0x4654) == child):  # WM_GETTEXT
        require(label.value == '正在打开文件传输台…', 'Unexpected startup feedback.')
        startup['noticeVerified'] = True
    return True


def exercise(proc, launch, profile, output, playwright, *, menu_evidence=None):
    started = time.monotonic()
    pair = wait_for(proc, lambda: windows(proc), 'native control and tray HWNDs', 45)
    main, tray = pair
    expected_pair = ((main, window_thread(proc, main, 'control'), 'FileTransitDeskControl'),
                     (tray, window_thread(proc, tray, 'tray'), 'FileTransitDeskWindow'))
    startup = {'pairMs': round((time.monotonic() - started) * 1000), 'incompleteSamples': 0,
               'noticeVerified': False,
               'measurement': 'From observation after Popen; visible HWND may still be loading. '
                              'Notice removal is not page readiness. Final check includes driver overhead.'}
    if not playwright and menu_evidence is None:
        startup['trayDuringNotice'] = {key: {'status': 'not observed'} for key in ('hidden', 'minimized')}

    def state(expected):
        if windows(proc, expected_pair) is None:
            if 'visibleMs' not in startup:
                startup['incompleteSamples'] += 1
            return False
        if not user.IsWindowVisible(main):
            return expected == 'hidden'
        return expected == ('minimized' if user.IsIconic(main) else 'visible')

    def check_loading_reopen():
        # Use the naturally slow first launch only. Never stall WebView2 to
        # manufacture a sample or count a post-navigation restore as a pass.
        for before, action in (('hidden', (WM_CLOSE,)), ('minimized', (WM_SYSCOMMAND, SC_MINIMIZE))):
            child = user.GetDlgItem(main, 0x4654)
            if not child:
                break
            sample = startup['trayDuringNotice'][before]
            sample.update(status='hide or minimize failed')
            post(proc, main, *action)
            wait_for(proc, lambda: state(before), f'{before} during startup', timeout=3, interval=0.02)
            pending = user.GetDlgItem(main, 0x4654) == child
            sample.update(status='restore failed', noticeAtClick=pending)
            clicked = time.monotonic()
            post(proc, tray, *TRAY_CLICK)
            wait_for(proc, lambda: state('visible'), 'tray restore during startup', timeout=3, interval=0.02)
            elapsed = round((time.monotonic() - clicked) * 1000)
            same_notice = pending and user.GetDlgItem(main, 0x4654) == child and bool(user.IsWindowVisible(child))
            sample.update(status='restored during notice' if same_notice else 'handoff not timed',
                          restoreMs=elapsed, sameNoticeVisible=same_notice,
                          foregroundAtRestore=user.GetForegroundWindow() == main)
            if not same_notice:
                break

    def presented():
        if not state('visible'):
            return False
        startup.setdefault('visibleMs', round((time.monotonic() - started) * 1000))
        if not opening_notice(proc, main, startup):
            return True
        if startup['noticeVerified'] and 'noticeMs' not in startup:
            startup['noticeMs'] = round((time.monotonic() - started) * 1000)
            startup['foregroundAtNotice'] = user.GetForegroundWindow() == main
            if 'trayDuringNotice' in startup:
                check_loading_reopen()
        return False

    try:
        wait_for(proc, presented, 'visible native control after startup feedback')
        startup['withoutNoticeMs'] = round((time.monotonic() - started) * 1000)
        if not startup['noticeVerified'] and startup['visibleMs'] > 1000:
            print('::warning::Slow first window; no verified startup feedback observed.', flush=True)
    except SystemExit:
        # Keep startup diagnostics even before the first capture, without
        # exporting window titles, user paths, process arguments or launch keys.
        startup.update(failedMs=round((time.monotonic() - started) * 1000),
                       controlOwned=owned(proc, main), trayOwned=owned(proc, tray),
                       controlVisible=bool(user.IsWindowVisible(main)), profileCreated=profile.is_dir())
        print('Native startup failed:', json.dumps(startup), flush=True)
        failed = menu_evidence if menu_evidence is not None else {}
        failed['failedStartup'] = startup
        (output / 'scales.json').write_text(json.dumps(failed, indent=2), encoding='utf-8')
        raise
    origin = control_origin(proc)
    dpi = user.GetDpiForWindow(main)
    require(dpi, 'Missing native window DPI.')
    evidence = menu_evidence if menu_evidence is not None else {
        'windowDpi': dpi, 'windowDpiSource': 'Windows GetDpiForWindow', 'webview2': {}}
    evidence['menuStartup' if menu_evidence is not None else 'startup'] = startup
    print('Native startup:', json.dumps(startup), flush=True)
    page = render = None
    if playwright:
        page, render = connect_renderer(proc, profile, playwright, origin, evidence)

    def check(label):
        print(f'Checking native HWNDs: {label}', flush=True)
        wait_for(proc, lambda: state('visible'), label)
        for hwnd in pair:
            require(user.SendMessageTimeoutW(hwnd, 0, 0, 0, 2, 3000, None), 'Window is hung.')
        require(control_origin(proc) == origin, 'Control listener changed.')
        if render:
            dimensions = render(output, label)
        else:
            surface = wait_for(proc, lambda: release_surface(proc, main, profile), 'responsive native WebView2 child')
            dimensions = {'responsiveSurface': surface}
        require(not user.GetDlgItem(main, 0x4654), 'Startup feedback remained over the control window.')
        if label in ('launch', 'tray-menu-baseline'):
            key = 'verifiedStartButtonMs' if render else 'responsiveSurfaceMs'
            startup[key] = round((time.monotonic() - started) * 1000)
            print('Startup handoff:', json.dumps(startup), flush=True)
        rect = W.RECT()
        require(user.GetClientRect(main, C.byref(rect)), 'Missing native client area.')
        dimensions['clientPixels'] = [rect.right, rect.bottom]
        if render:
            width, height = dimensions['pixels']
            require(abs(rect.right - width) <= 3 and abs(rect.bottom - height) <= 3,
                    'WebView2 does not fill the native client area.')
        require(user.GetWindowRect(main, C.byref(rect)), 'Missing native outer frame.')
        dimensions['framePixels'] = [rect.right - rect.left, rect.bottom - rect.top]
        record(output, evidence, label, dimensions)

    if menu_evidence is not None:
        check('tray-menu-baseline')
        exercise_menu(proc, pair, output, evidence, page, origin, check, state)
        quit_from_tray(proc, pair)
        return evidence

    if render:
        evidence['settingsClicks'] = {'status': 'not measured'}
    check('launch')
    original = evidence['webview2']['launch']['framePixels']
    if render:
        require(not user.IsZoomed(main), 'Expected a normal window before maximize.')
        for command, zoomed, label in ((SC_MAXIMIZE, True, 'native-maximized'),
                                       (SC_RESTORE, False, 'native-unmaximized')):
            post(proc, main, WM_SYSCOMMAND, command)
            wait_for(proc, lambda: state('visible') and bool(user.IsZoomed(main)) == zoomed, label)
            check(label)  # Recheck the HWND pair, actual client extent, rendered page and hit target.
            require(bool(user.IsZoomed(main)) == zoomed, 'Native maximize state did not persist.')
        restored_size = evidence['webview2']['native-unmaximized']['framePixels']
        require(all(abs(a - b) <= 2 for a, b in zip(original, restored_size)),
                'Restoring from maximized did not recover the original frame size.')

    post(proc, main, WM_SYSCOMMAND, SC_MINIMIZE)
    wait_for(proc, lambda: state('minimized'), 'minimize')
    # Every real tray callback dispatches reopen on its own goroutine.
    for _ in range(20):
        post(proc, tray, *TRAY_CLICK)
    check('tray-burst')
    # All timings start at the same tray click. Check the HWND first; the test build
    # also probes the real page before any screenshot, listener enumeration or disk I/O.
    def restored():
        require(owned(proc, main), 'Control HWND lost during warm restore.')
        return user.IsWindowVisible(main) and not user.IsIconic(main)

    samples, dom_hits, actionable, costs = [], [], [], []
    button = start_button(page) if render else None
    # Resolve once before the timed cycles. ElementHandle.evaluate does not auto-scroll,
    # re-resolve a locator, wait for stability or synthesize input.
    handle = button.element_handle(timeout=5000) if render else None
    target = 300
    for index in range(5):
        time.sleep(1.2)
        post(proc, main, WM_CLOSE)
        wait_for(proc, lambda: state('hidden'), 'close to tray')
        started = time.perf_counter_ns()
        post(proc, tray, *TRAY_CLICK)
        wait_for(proc, restored, 'warm HWND restore', interval=0.005)
        require(user.SendMessageTimeoutW(main, 0, 0, 0, 2, 3000, None) and restored(),
                'Restored control HWND is unresponsive or no longer visible.')
        hwnd_ready = time.perf_counter_ns()
        if render:
            wait_for(proc, lambda: handle.evaluate(BUTTON_HIT), 'visible DOM button center hit',
                     timeout=5, interval=0.005)
            dom_ready = time.perf_counter_ns()
            before, returned, evaluated = probe_start_button(button)
            actionable.append(round((evaluated - started) / 1_000_000, 3))
            costs.append({'trialMs': round((returned - before) / 1e6, 3),
                          'evaluateMs': round((evaluated - returned) / 1e6, 3)})
            dom_hits.append(round((dom_ready - started) / 1_000_000, 3))
            evidence['warmDomHit'] = {
                'measurement': 'Tray click to first observed visible enabled DOM center hit after HWND ready; includes polling and driver round trips, not trial or first paint',
                'samplesMs': dom_hits, 'p50Ms': median(dom_hits), 'maxMs': max(dom_hits),
            }
            evidence['warmActionable'] = {
                'measurement': 'Tray click to WebView2 start button trial and center hit test, including probe overhead; no click or screenshot',
                'samplesMs': actionable, 'p50Ms': median(actionable), 'maxMs': max(actionable),
                'probeCosts': costs,
            }
        samples.append(round((hwnd_ready - started) / 1_000_000, 3))
        evidence['warmRestore'] = {
            'measurement': 'Tray click to same visible, non-minimized HWND answering WM_NULL; not page readiness or first paint',
            'samplesMs': samples, 'p50Ms': median(samples), 'maxMs': max(samples),
            'targetMs': target, 'overTargetCount': sum(value > target for value in samples),
        }
        check(f'tray-reopen-{index+1}')
    print('Warm HWND only:', json.dumps(evidence['warmRestore']), flush=True)
    if render:
        handle.dispose()
        print('Warm WebView2 DOM hit:', json.dumps(evidence['warmDomHit']), flush=True)
        print('Warm WebView2 actionability:', json.dumps(evidence['warmActionable']), flush=True)
    if max(samples) > target:
        print(f'::warning::Warm HWND restore exceeded the {target} ms target; see all samples in scales.json.')
    post(proc, main, WM_CLOSE)
    wait_for(proc, lambda: state('hidden'), 'hide before second launch')
    second = launch()
    try:
        require(second.wait(timeout=10) == 0, 'Second launch failed.')
    finally:
        if second.poll() is None:
            second.kill()
            second.wait()
    check('second-launch')

    def resize(width, height, label):
        require(state('visible') and user.SetWindowPos(main, None, 0, 0, width, height, 0x16),
                'Cannot resize the native control.')  # NOMOVE | NOZORDER | NOACTIVATE
        check(label)
        actual = evidence['webview2'][label]['framePixels']
        require(abs(actual[0] - width) <= 2 and abs(actual[1] - height) <= 2, 'Unexpected native frame size.')

    resize(min(original[0], round(760*dpi/96)), min(original[1], round(540*dpi/96)), 'native-narrow')
    resize(*original, 'native-restored')

    if render:
        try:
            for name, preference in (('浅色', 'light'), ('深色', 'dark')):
                require(state('visible'), 'Control hidden before switching theme.')
                select_theme(page, name, preference)
                check(f'theme-{preference}')
            views = evidence['webview2']
            require(views['theme-light']['meanLuma'] > views['theme-dark']['meanLuma'] + 20,
                    'Light and dark screenshots do not show a distinct brightness change.')
        finally:
            select_theme(page, '跟随系统', 'auto')

        # These are CDP viewport/DPR overrides, NOT real Windows DPI or monitor changes.
        for scale in (100, 125, 150, 175, 200, None):
            ratio = (scale or 100) / 100
            width, height = (round(1280/ratio), round(880/ratio)) if scale else (390, 740)
            label = f'emulated-{scale}' if scale else 'emulated-narrow'
            render(output, label, (width, height, ratio))
        for width, height in ((1366, 768), (1920, 1080), (2560, 1440)):
            label = f'emulated-{width}x{height}'
            render(output, label, (width, height, 1))
        check('restored')
        # Last operation on this disposable renderer; later checks launch fresh profiles.
        measure_settings_clicks(proc, pair, state, page, output, evidence)
    quit_from_tray(proc, pair)
    return evidence


def exercise_menu(proc, pair, output, evidence, page, origin, check, state):
    main, tray = pair
    menu_checks = evidence['trayContextMenu'] = []
    if page:
        document = page.evaluate_handle('document')
        original_url = page.url
        requests = {'navigation': 0, 'exchange': 0}

        def observe(request):
            if request.is_navigation_request():
                requests['navigation'] += 1
            if request.url == origin + '/control/api/exchange':
                requests['exchange'] += 1

        page.on('request', observe)
    try:
        for index, initial in enumerate(('hidden', 'visible', 'hidden', 'hidden'), 1):
            label = f'tray-menu-{index}'
            print(f'Checking native tray menu: {index} from {initial}', flush=True)
            result = {'from': initial, 'action': 'MSAA accDoDefaultAction', 'verified': False}
            menu_checks.append(result)
            try:
                if initial == 'hidden':
                    post(proc, main, WM_CLOSE)
                wait_for(proc, lambda: state(initial), label + ' initial state')
                result['activeBeforeMenu'] = active_on_own_thread(proc, main)
                result['check'] = 'restore hidden window' if initial == 'hidden' else 'reuse visible window'
                open_from_tray_menu(proc, tray, result)
                wait_for(proc, lambda: state('visible') and active_on_own_thread(proc, main),
                         label + ' original control activation', timeout=5)
                result['activeOnControlThread'] = True
                check(label)
                require(state('visible'), 'Tray selection changed the control or tray HWND.')
                if page:
                    require(document.evaluate('previous => previous === document') and page.url == original_url
                            and not any(requests.values()), 'Tray menu reloaded or reauthorized the control page.')
                    result.update(documentCheck='same document', **requests)
                else:
                    result.update(documentCheck='not available without CDP')
                result.update(verified=True, sameOwnerAndWindows=True)
            finally:
                (output / 'scales.json').write_text(json.dumps(evidence, indent=2), encoding='utf-8')
                print('Native tray menu Open:', json.dumps(result), flush=True)
    finally:
        if page:
            page.remove_listener('request', observe)
            document.dispose()


# Observe the application's own trusted input and rendered status. The first rAF with a
# visible changed status is a rendering opportunity, not proof of physical presentation.
WATCH_CLICK = '''(button, starting) => {
    const region = button.closest('.hd-access');
    const initial = starting ? '未开启' : '已开启';
    const pending = starting ? '正在开启' : '正在停止';
    const final = starting ? '已开启' : '未开启';
    const status = region.querySelector('.hd-status[role=status]');
    if (status.textContent.trim() !== initial) throw Error('Unexpected initial status');
    return {result: new Promise(resolve => {
        let down, click, feedback, pendingObserved = false;
        const timeout = setTimeout(() => resolve(null), 12000);
        const deadline = performance.now() + 12000;
        button.addEventListener('pointerdown', e => { if (e.isTrusted) down = e.timeStamp }, {once: true});
        button.addEventListener('click', e => {
            if (!e.isTrusted || down === undefined) return resolve(null);
            click = e.timeStamp;
            requestAnimationFrame(sample);
        }, {once: true});
        function sample() {
            if (performance.now() > deadline) return resolve(null);
            const text = status.textContent.trim();
            const rect = status.getBoundingClientRect();
            if (document.visibilityState === 'visible' && (text === pending || text === final) &&
                status.checkVisibility({opacityProperty: true, visibilityProperty: true}) &&
                rect.top >= 0 && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth) {
                const now = performance.now();
                feedback ??= now;
                pendingObserved ||= text === pending;
                if (text === final && region.querySelector('.hd-main-action[aria-disabled="false"]')) {
                    clearTimeout(timeout);
                    const caption = region.querySelector('.hd-caption');
                    return resolve({downToFeedbackMs: feedback - down, clickToFeedbackMs: feedback - click,
                        downToCompleteMs: now - down, clickToCompleteMs: now - click,
                        pendingObserved, captionAnimationMs: parseFloat(getComputedStyle(caption).animationDuration) * 1000});
                }
            }
            requestAnimationFrame(sample);
        }
    })};
}'''


WATCH_SAVE = '''button => {
    const dialog = button.closest('dialog[open]');
    const probe = {ms: null};
    button.addEventListener('click', event => {
        if (!event.isTrusted) return;
        requestAnimationFrame(function sample() {
            const status = document.querySelector('.hd-access .hd-status[role=status]');
            const title = document.querySelector('.hd-access .hd-caption h3');
            const rect = title?.getBoundingClientRect();
            if (!dialog.open && document.visibilityState === 'visible' && status?.textContent.trim() === '未开启' &&
                title?.textContent.trim() === '开启后仅本机可访问' &&
                title.checkVisibility({opacityProperty: true, visibilityProperty: true}) &&
                rect.top >= 0 && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth) {
                probe.ms = performance.now() - event.timeStamp;
            } else if (performance.now() - event.timeStamp < 10000) requestAnimationFrame(sample);
        });
    }, {once: true});
    return probe;
}'''


# Shell.Windows is read-only here except for Quit on a unique, newly registered
# Explorer window. Never enumerate folder contents or return paths to the log.
SHELL_INBOX = r'''
$ErrorActionPreference = 'Stop'
$shell = New-Object -ComObject Shell.Application
if ($env:FTD_PHASE -eq 'before') {
    foreach ($window in $shell.Windows()) { [long]$window.HWND }
    exit 0
}
$old = $env:FTD_OLD -split ','
$deadline = [DateTime]::UtcNow.AddSeconds(10)
do {
    $windows = @($shell.Windows())
    $found = @(foreach ($window in $windows) {
        if (!$window.HWND -or $old -contains [string]$window.HWND) { continue }
        if ($window.FullName -ne "$env:SystemRoot\explorer.exe") { continue }
        $folder = $window.Document.Folder
        if ($folder.Self.Path -ne $env:FTD_INBOX) { continue }
        if ($folder.ParseName($env:FTD_MARKER).Path -eq $env:FTD_FILE) { $window }
    })
    if ($found.Count -gt 1) { exit 2 }
    if ($found.Count -eq 1) {
        $target = $found[0]
        $handle = [long]$target.HWND
        if ($env:FTD_PHASE -eq 'find') { $handle; exit 0 }
        # Refuse a reused frame or another tab sharing the same top-level HWND.
        if ($env:FTD_PHASE -ne 'close' -or $handle -ne [long]$env:FTD_TARGET -or
            @($windows | Where-Object { $_.HWND -eq $handle }).Count -ne 1 -or
            $target.Document.Folder.Self.Path -ne $env:FTD_INBOX) { exit 3 }
        $target.Quit()
        exit 0
    }
    Start-Sleep -Milliseconds 150
} while ([DateTime]::UtcNow -lt $deadline)
exit 4
'''


def check_inbox(proc, page, origin, data, state, output, evidence):
    inbox = data / 'desk-inbox'
    require(control_origin(proc) == origin and Path(state['inbox']) == inbox
            and inbox.resolve(strict=True) == inbox and inbox.is_dir() and not any(inbox.iterdir()),
            'Refusing to write outside the fresh, empty guest inbox.')
    marker = inbox / f'smoke-{uuid4().hex}.txt'
    with marker.open('x', encoding='ascii') as f:
        f.write('Disposable inbox check.\n')

    def shell(phase, old='', target=0):
        ps = Path(os.environ['SystemRoot']) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
        env = dict(os.environ, FTD_PHASE=phase, FTD_INBOX=str(inbox), FTD_MARKER=marker.name,
                   FTD_FILE=str(marker), FTD_OLD=old, FTD_TARGET=str(target))
        run = subprocess.run([ps, '-NoProfile', '-NonInteractive', '-Command', SHELL_INBOX],
                             env=env, stdin=subprocess.DEVNULL, capture_output=True, timeout=15)
        require(run.returncode == 0, f'Explorer {phase} check failed ({run.returncode}).')
        return [int(line) for line in run.stdout.splitlines() if line.strip()]

    result = evidence['inboxReveal'] = {'native': 'not verified'}
    try:
        group = page.get_by_role('group', name='文件与传输', exact=True)
        group.get_by_role('button', name='收件箱', exact=True).click(timeout=5000)
        dialog = page.get_by_role('dialog', name='收件箱', exact=True)
        dialog.get_by_role('listitem').get_by_text(marker.name, exact=True).wait_for(state='visible', timeout=5000)
        path = dialog.locator('p.hd-path')
        require(path.is_visible() and Path(path.inner_text()) == inbox, 'Unexpected inbox dialog path.')
        result.update(markerRow=True, pathMatched=True)
        user.GetShellWindow.restype = W.HWND
        desktop = bool(user.GetShellWindow())
        result['shellDesktop'] = desktop
        old = ','.join(map(str, shell('before'))) if desktop else ''
        with page.expect_response(origin + '/control/api/reveal', timeout=10000) as response:
            dialog.get_by_role('button', name='打开收件箱文件夹', exact=True).click(timeout=5000)
        reply = response.value
        result['postStatus'] = reply.status
        require(reply.request.method == 'POST' and reply.request.post_data_json == {}
                and reply.status == 200 and reply.json().get('ok') is True, 'Inbox reveal POST failed.')
        result['postConfirmed'] = True
        if desktop:
            hwnd, = shell('find', old)
            name = C.create_unicode_buffer(64)
            require(user.GetClassNameW(hwnd, name, len(name)) and name.value in ('CabinetWClass', 'ExploreWClass'),
                    'Unexpected Explorer window class.')
            result.update(newWindow=True, folderAndMarkerMatched=True)
            try:
                wait_for(proc, lambda: user.IsWindowVisible(hwnd) and not user.IsIconic(hwnd),
                         'visible Explorer inbox', timeout=5)
                result['visible'] = True
            finally:
                shell('close', old, hwnd)
                wait_for(proc, lambda: not user.IsWindow(hwnd), 'verified Explorer window closure', timeout=5)
                result['closed'] = True
            result['native'] = 'verified'
        else:
            require(not user.GetShellWindow(), 'Shell desktop appeared without a safe pre-click window baseline.')
            result['native'] = 'unavailable: no shell desktop'
            print('::warning::Inbox UI and POST only; native Explorer unavailable (GetShellWindow returned NULL).')
        dialog.get_by_role('button', name='关闭', exact=True).click(timeout=5000)
        dialog.wait_for(state='hidden', timeout=5000)
    finally:
        (output / 'scales.json').write_text(json.dumps(evidence, indent=2), encoding='utf-8')
        print('Inbox reveal:', json.dumps(result), flush=True)


# The DOM File placeholder and a FileSystemHandle are different WebView2
# transports. Observe each independently, without changing the app's drop action.
WATCH_DIRECTORY = r'''() => {
  const host = window.chrome?.webview
  function send(probe, object) {
    if (!object) return {stage: 'missing'}
    if (!host?.postMessageWithAdditionalObjects) return {stage: 'unavailable'}
    return new Promise(resolve => {
      function finish(result) {
        clearTimeout(timer)
        host.removeEventListener('message', receive)
        resolve(result)
      }
      function receive(event) {
        if (event.data?.probe === probe) finish(event.data)
      }
      const timer = setTimeout(() => finish({stage: 'no-reply'}), 3000)
      host.addEventListener('message', receive)
      try { host.postMessageWithAdditionalObjects(`ftd-test:${probe}`, [object]) }
      catch { finish({stage: 'send-rejected'}) }
    })
  }
  const result = {input: 'no-drop'}
  window.addEventListener('drop', async event => {
    const items = Array.from(event.dataTransfer?.items ?? []).filter(item => item.kind === 'file')
    if (!event.isTrusted) { result.input = 'untrusted'; return }
    if (items.length !== 1) { result.input = 'item-count'; return }
    const item = items[0]
    let entry
    try { entry = item.webkitGetAsEntry?.() } catch { result.input = 'entry-rejected'; return }
    if (!entry?.isDirectory) { result.input = entry?.isFile ? 'file-entry' : 'no-entry'; return }
    result.input = 'directory'
    // Both objects must be requested in the synchronous drop callback.
    let handle
    try { handle = item.getAsFileSystemHandle?.() } catch { result.handle = {stage: 'get-rejected'} }
    let pending
    try { pending = send('directory-file', item.getAsFile()) }
    catch { pending = {stage: 'get-rejected'} }
    try {
      const object = await handle
      result.handle ??= object?.kind === 'directory'
        ? await send('directory-handle', object) : {stage: 'missing'}
    } catch { result.handle = {stage: 'get-rejected'} }
    result.file = await pending
    result.done = true
  }, {capture: true, once: true})
  return result
}'''


def drop_directory(page, session, directory):
    target = page.locator('.hd-dropzone')
    target.scroll_into_view_if_needed(timeout=5000)
    point = target.evaluate('''el => {
        const r = el.getBoundingClientRect(), x = r.x + r.width/2, y = r.y + r.height/2
        return el.contains(document.elementFromPoint(x,y)) ? {x,y} : null
    }''')
    require(point, 'Directory drop target not reachable.')
    for action in ('dragEnter', 'dragOver', 'drop'):
        session.send('Input.dispatchDragEvent', dict(point, type=action, data={
            'items': [], 'files': [str(directory)], 'dragOperationsMask': 1,
        }))


def shell_drop(proc, main, page, path):
    # The -send check hides/restores the owner twice. A successful DOM hit
    # test alone doesn't mean another runner window isn't covering that point.
    require(owned(proc, main) and user.IsWindowVisible(main) and not user.IsIconic(main),
            'No visible Shell drop target.')
    flags = 0x13  # SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE
    require(user.SetWindowPos(main, W.HWND(-1), 0, 0, 0, 0, flags), 'Cannot expose the test window.')
    try:
        target = page.locator('.hd-dropzone')
        target.scroll_into_view_if_needed(timeout=5000)
        point = target.evaluate('''el => {
            const r = el.getBoundingClientRect(), x = r.x + r.width/2, y = r.y + r.height/2
            return el.contains(document.elementFromPoint(x, y)) && !el.disabled
                ? [Math.round(x * devicePixelRatio), Math.round(y * devicePixelRatio)] : null
        }''')
        require(point and owned(proc, main), 'No active drop zone in the test window.')
        helper = Path(os.environ['RUNNER_TEMP']) / 'smoke-drop.exe'
        result = subprocess.run([helper, str(main), str(proc.pid), *map(str, point), path], timeout=12)
        require(result.returncode == 0, f'Native Shell drop failed at stage {result.returncode}.')
    finally:
        if owned(proc, main):
            require(user.SetWindowPos(main, W.HWND(-2), 0, 0, 0, 0, flags), 'Cannot restore test window order.')


def check_directory_drop(proc, main, page, origin, data, resources, output, evidence):

    # CDP-generated drag in the ordinary windowed controller, not physical OLE input.
    session = page.context.new_cdp_session(page)
    result = evidence['directoryDrop'] = {'probeInput': 'CDP Input.dispatchDragEvent', 'samples': [], 'matchedBoth': []}
    outbox = data / 'outbox'
    # A fresh controller creates the outbox lazily on the first file import.
    require(data.resolve(strict=True) == data and not os.path.lexists(outbox), 'Expected no prior outbox.')
    writes, picks = [], []
    form = page.get_by_role('dialog', name='添加共享内容', exact=True)
    apply = form.get_by_role('button', name='应用', exact=True)

    def observe(request):
        if request.method == 'POST' and request.url == origin + '/control/api/pick':
            picks.append(request.post_data_json)
            return
        if request.method not in ('GET', 'HEAD', 'OPTIONS'):
            writes.append(request.url == origin + '/control/api/save' and request.method == 'POST')

    def snapshot():
        with page.expect_response(origin + '/control/api/state', timeout=15000) as poll:
            pass
        state = poll.value.json() if poll.value.ok else {}
        require(state.get('running') is False and state.get('stopping') is False and not state.get('error'),
                'Unexpected service change during folder confirmation.')
        return state['settings']['resources']

    def prefilled(directory, number):
        form.wait_for(state='visible', timeout=5000)
        page.wait_for_function('''() => !!document.querySelector('dialog[open] #hd-path')?.value &&
            document.fonts.status === 'loaded' &&
            document.querySelector('dialog[open]').getAnimations().every(a => a.playState !== 'running')''', timeout=5000)
        require(len(picks) == number and set(picks[-1]) == {'type', 'dropId'} and picks[-1]['type'] == 'directory'
                and re.fullmatch('[0-9a-f]{32}', picks[-1]['dropId']) and len({p['dropId'] for p in picks}) == number,
                'Expected a fresh, path-free native folder handoff.')
        require(Path(form.locator('#hd-path').input_value()) == directory
                and form.get_by_role('radio', name='文件夹', exact=True).is_checked() and apply.is_enabled()
                and '原文件夹' in form.locator('#hd-folder-hint').inner_text()
                and form.get_by_role('checkbox', name='允许浏览和下载', exact=True).is_checked()
                and not form.get_by_role('checkbox', name='允许上传', exact=True).is_checked(),
                'Dropped folder or initial permissions did not match.')
        require(not writes and not os.path.lexists(outbox), 'Folder published or copied without confirmation.')

    page.on('request', observe)
    try:
        result['runtime'] = page.context.browser.version
        for empty in (True, False):
            directory = data.parent / ('空文件夹' if empty else '行程 资料')
            directory.mkdir()
            if not empty:
                with (directory / 'sample.txt').open('x', encoding='ascii') as f:
                    f.write('Disposable folder drop check.')
            sample = {'empty': empty, 'entry': 'dispatch', 'prefilled': False}
            result['samples'].append(sample)
            probe = page.evaluate_handle(WATCH_DIRECTORY)
            try:
                drop_directory(page, session, directory)
                page.wait_for_function("p => p.input !== 'no-drop'", arg=probe, timeout=3000)
                sample['entry'] = probe.evaluate('p => p.input')
                require(sample['entry'] == 'directory', 'No trusted directory event for this WebView2 runtime.')
                page.wait_for_function('p => p.done', arg=probe, timeout=10000)
                value = probe.json_value()
            finally:
                probe.dispose()
            for key in ('file', 'handle'):
                reply = value[key]
                stage = reply['stage']
                require(stage in ('ok', 'args2', 'objects', 'count', 'item', 'file', 'handle', 'kind', 'path',
                                  'missing', 'unavailable', 'send-rejected', 'get-rejected', 'no-reply'),
                        'Unexpected directory transport stage.')
                if stage == 'ok':
                    require(Path(reply['path']) == directory, 'Directory probe returned a different path.')
                else:
                    require('path' not in reply, 'Unexpected path on failed directory probe.')
                sample[key] = 'path-matched' if stage == 'ok' else stage
            prefilled(directory, len(result['samples']))
            sample['prefilled'] = True
            form.get_by_role('button', name='取消', exact=True).click(timeout=5000)
            form.wait_for(state='hidden', timeout=5000)
        require(snapshot() == resources, 'Shared items changed during the directory probe.')
        require(not page.get_by_role('dialog', name='导入文件', exact=True).count(),
                'Directory drop unexpectedly offered a file import.')
        require(not writes and not os.path.lexists(outbox), 'Unexpected write request or outbox creation during directory probe.')
        result['cancelledBothWithoutMutation'] = True
        for key in ('file', 'handle'):
            if len(result['samples']) == 2 and all(s.get(key) == 'path-matched' for s in result['samples']):
                result['matchedBoth'].append(key)
        require('file' in result['matchedBoth'], 'Expected native File paths for both folder samples.')

        # No test message or observer for this drop. Only the production editor
        # and authenticated handoff may determine which original is saved.
        result['stage'] = 'unassisted drop'
        folder = data.parent / '行程 资料'
        original = (folder / 'sample.txt').stat()
        result['input'] = 'Shell IDataObject / DoDragDrop'
        shell_drop(proc, main, page, folder)
        prefilled(folder, 3)
        form.get_by_role('checkbox', name='允许上传', exact=True).check(timeout=5000)
        require(not form.locator('[role=alert]').count() and page.url == origin + '/control'
                and not re.search(r'[\\/]|key=|bearer ', form.inner_text(), re.I), 'Unexpected text in folder dialog.')
        result['pathMask'] = save_masked_dialog(form, '#hd-path', 1, output / 'folder-drop.png')
        require(not writes and snapshot() == resources, 'Folder change reached the service before confirmation.')
        result['stage'] = 'confirm original'
        with page.expect_response(origin + '/control/api/save', timeout=10000) as saved:
            apply.click(timeout=5000)
        reply = saved.value
        receipt = reply.json()
        require(reply.ok and receipt.get('ok') is True and len(receipt.get('added', [])) == 1
                and reply.request.post_data_json.get('dropId') == picks[-1]['dropId'], 'Missing folder receipt.')
        form.wait_for(state='hidden', timeout=5000)
        entry = receipt['added'][0]
        require(entry.get('id') and Path(entry['inputPath']) == folder and Path(entry['path']) == folder,
                'Receipt did not identify the original folder.')
        added = snapshot()
        matches = [r for r in added if r['id'] == entry['id']]
        require(writes == [True] and len(matches) == 1 and [r for r in added if r not in matches] == resources,
                'Expected exactly one added directory.')
        item = matches[0]
        require(item['type'] == 'directory' and Path(item['path']) == folder and item['name'] == folder.name
                and item['allowDownload'] is True and item['allowUpload'] is True and not item.get('disabled')
                and not os.path.lexists(outbox), 'Shared directory, permissions or outbox mismatch.')
        result.update(verifiedOriginal=True, verifiedPermissions=True, stage='undo')
        with page.expect_response(origin + '/control/api/save', timeout=10000) as undone:
            page.get_by_role('button', name='撤销添加', exact=True).click(timeout=5000)
        require(undone.value.ok and undone.value.json().get('ok') is True
                and 'dropId' not in undone.value.request.post_data_json and snapshot() == resources
                and writes == [True, True] and len(picks) == 3 and not os.path.lexists(outbox),
                'Undo failed to restore the previous resource list.')
        require(os.path.samestat(original, (folder / 'sample.txt').stat()) and
                (folder / 'sample.txt').read_bytes() == b'Disposable folder drop check.', 'Original file changed.')
        result.update(stage='complete', picks=len(picks), restored=True, originalIntact=True, outboxAbsent=True)
    finally:
        page.remove_listener('request', observe)
        session.detach()
        (output / 'scales.json').write_text(json.dumps(evidence, indent=2), encoding='utf-8')
        print('Directory drop probe:', json.dumps(result), flush=True)


def check_send_file(exe, proc, pair, page, origin, data, resources, output, evidence):
    # Exercise the Explorer verb's -send argument, not the registry or Explorer.
    # The added -data always routes the second instance to this disposable owner.
    result = evidence['sendFile'] = {'stage': 'prepare', 'verified': False, 'senderExits': [],
                                   'senderWindowChecks': []}
    main, tray = pair
    expected = ((main, window_thread(proc, main, 'control'), 'FileTransitDeskControl'),
                (tray, window_thread(proc, tray, 'tray'), 'FileTransitDeskWindow'))
    banner = page.get_by_role('region', name='待分享文件', exact=True)
    search = page.get_by_role('searchbox', name='搜索名称或路径', exact=True)
    rows = page.get_by_test_id('host-resource')
    source = data.parent / '发送 示例.txt'
    content = b'Disposable direct-share check.\n'
    row = rows.filter(has=page.get_by_role('button', name=source.name, exact=True))
    toggle = row.get_by_role('switch', name='共享 ' + source.name, exact=True)
    writes = []

    def observe(request):
        if request.method not in ('GET', 'HEAD', 'OPTIONS'):
            writes.append(request.method == 'POST' and request.url == origin + '/control/api/save')

    def unchanged():
        return (source.resolve(strict=True) == source and os.path.samestat(original, source.stat())
                and source.read_bytes() == content)

    def sample_sender(sender, sample):
        # Inspect either class immediately, including hidden and owned top-level
        # windows. The normal windows() helper instead waits for a complete pair.
        @callback
        def inspect(hwnd, _):
            if owned(sender, hwnd):
                name = C.create_unicode_buffer(64)
                user.GetClassNameW(hwnd, name, len(name))
                if name.value in ('FileTransitDeskControl', 'FileTransitDeskWindow'):
                    sample['observed'] = name.value
                    return False
            return True

        for thread in psutil.Process(sender.pid).threads():
            if sender.poll() is not None:
                break
            user.EnumThreadWindows(thread.id, inspect, 0)
            sample['threadScans'] += 1
            require(not sample['observed'], 'Sampled a control or tray window in the sender process.')

    def send(argument):
        require(unchanged() and not banner.count() and control_origin(proc) == origin,
                'Unexpected source, pending request or listener.')
        post(proc, main, WM_CLOSE)
        wait_for(proc, lambda: not user.IsWindowVisible(main), 'hide original control before send')
        sender = subprocess.Popen([exe, '-data', data, '-send', argument], stdin=subprocess.DEVNULL,
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            # Sampling cannot exclude transient HWNDs between scans or before the first scan.
            sample = {'mode': 'sampled', 'threadScans': 0, 'observed': None}
            result['senderWindowChecks'].append(sample)
            deadline = time.monotonic() + 10
            while sender.poll() is None:
                try:
                    sample_sender(sender, sample)
                    sender.wait(timeout=0.05)
                except psutil.NoSuchProcess:
                    break  # Exited between poll and enumeration; still require exit code zero below.
                except subprocess.TimeoutExpired:
                    require(time.monotonic() < deadline, 'Sender did not exit promptly.')
            code = sender.wait(timeout=1)
            result['senderExits'].append(code)
            require(code == 0, 'Second instance did not forward the file.')
        finally:
            if sender.poll() is None:
                sender.kill()
                sender.wait()
        wait_for(proc, lambda: windows(proc, expected) == pair and user.IsWindowVisible(main)
                 and not user.IsIconic(main), 'original control restored by send')
        # Only the app may consume /system; a separate fetch could steal pendingFile.
        banner.wait_for(state='visible', timeout=20000)
        require(Path(banner.locator('p').text_content()) == source, 'Pending file does not match the source.')

    def snapshot(save_count):
        # Wait for a fresh application poll, not the pre-click snapshot or optimistic UI.
        with page.expect_response(origin + '/control/api/state', timeout=15000) as poll:
            pass
        state = poll.value.json() if poll.value.ok else {}
        settings = state.get('settings', {})
        require(state.get('running') is False and state.get('stopping') is False and not state.get('error')
                and settings.get('mode') == 'quick' and settings.get('access') == 'open'
                and settings.get('autoHost') is False and settings.get('host') == '127.0.0.1'
                and control_origin(proc) == origin and start_button(page).is_visible(), 'Expected stopped visitor profile.')
        require(writes == [True] * save_count and not os.path.lexists(data / 'outbox'),
                'Unexpected write request or imported copy during send.')
        wait_for(proc, lambda: windows(proc, expected) == pair, 'original send HWND pair')
        require(document.evaluate('original => original === document') and page.context.pages == [page]
                and user.IsWindowVisible(main) and not user.IsIconic(main),
                'Original window or document not retained after send.')
        return settings['resources']

    def save(button):
        with page.expect_response(origin + '/control/api/save', timeout=10000) as response:
            button.click(timeout=5000)
        require(response.value.ok and response.value.json().get('ok') is True, 'Send resource save failed.')

    def located(paused):
        # No click, trial, focus or scroll on the row: locateResources must do this itself.
        page.wait_for_function('''path => {
            const el = document.activeElement;
            if (document.visibilityState !== 'visible' || !el.matches('.hd-resource[aria-pressed="true"]') ||
                el.title !== path || !el.checkVisibility({opacityProperty: true, visibilityProperty: true})) return false;
            const r = el.getBoundingClientRect();
            return el.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2));
        }''', arg=str(source), timeout=5000)
        require(search.input_value() == '' and row.count() == 1 and row.is_visible() and toggle.is_checked() != paused
                and ('已暂停' in row.locator('.hd-item-copy small').inner_text()) == paused,
                'Located row not unique, unfiltered, or in the expected state.')

    document = page.evaluate_handle('document')
    page.on('request', observe)
    try:
        require(data.is_absolute() and data.resolve(strict=True) == data and data.parent.parent == Path(os.environ['RUNNER_TEMP'])
                and not os.path.lexists(data / 'outbox'), 'Expected the disposable interaction profile.')
        with source.open('xb') as f:
            f.write(content)
        original = source.stat()
        result['stage'] = 'first send'
        send(source)
        require(snapshot(0) == resources and not row.count(), 'File shared before confirmation.')
        result.update(pendingOnly=True, stage='confirm add')
        save(banner.get_by_role('button', name='添加到共享文件', exact=True))
        banner.wait_for(state='hidden', timeout=5000)
        located(False)
        added = snapshot(1)
        matches = [entry for entry in added if Path(entry['path']) == source]
        require(len(matches) == 1 and [r for r in added if r not in matches] == resources,
                'Expected exactly one added original file.')
        entry = matches[0]
        require(entry.get('id') and entry['type'] == 'file' and entry['name'] == source.name
                and entry['allowDownload'] and not entry['allowUpload'] and not entry.get('disabled'),
                'Expected a saved download-only file.')
        result.update(addedOriginal=True, stage='confirm pause')
        toggle.click(timeout=5000)
        confirm = page.get_by_role('dialog', name='暂停共享这项内容？', exact=True)
        save(confirm.get_by_role('button', name='确认暂停', exact=True))
        confirm.wait_for(state='hidden', timeout=5000)
        paused = snapshot(2)
        require(paused == [*resources, dict(entry, disabled=True)] and not toggle.is_checked(),
                'Paused state or original resource identity not persisted.')
        # Deselect the file as well as filtering it out, so stale selection cannot pass.
        rows.get_by_role('button', name='收件箱', exact=True).click(timeout=5000)
        search.fill('desk-inbox', timeout=5000)
        require(not row.count() and rows.count() == 1, 'Search did not exclude the paused file.')
        result.update(pausedAndFiltered=True, stage='repeat send')
        alternate = source.as_posix()
        require(alternate != str(source), 'Expected a different spelling for the second send.')
        send(alternate)
        require('仍处于暂停' in banner.locator('#hd-pending-hint').inner_text()
                and search.input_value() == 'desk-inbox' and not row.count() and snapshot(2) == paused,
                'Repeat send did not preserve the filtered, paused resource.')
        result['stage'] = 'locate existing'
        banner.get_by_role('button', name='在列表中查看', exact=True).click(timeout=5000)
        banner.wait_for(state='hidden', timeout=5000)
        located(True)
        require(snapshot(2) == paused and rows.count() == len(paused), 'Viewing the file changed saved resources.')
        require(unchanged(), 'Original file was replaced or modified.')
        result.update(stage='complete', verified=True, sameWindowAndDocument=True, stopped=True,
                      selectedPausedOriginal=True, alternateSeparators=True, searchCleared=True, saves=len(writes), outboxAbsent=True)
    finally:
        (output / 'scales.json').write_text(json.dumps(evidence, indent=2), encoding='utf-8')
        print('Send file:', json.dumps(result), flush=True)
        page.remove_listener('request', observe)
        document.dispose()


def check_shell_file(proc, main, page, origin, data, evidence):
    source = data.parent / '拖入 文件.txt'
    contents = b'Disposable native file drop.\r\n'
    source.write_bytes(contents)
    shell_drop(proc, main, page, source)
    form = page.get_by_role('dialog', name='导入文件', exact=True)
    form.get_by_role('listitem').filter(has_text=source.name).wait_for(timeout=5000)
    outbox = data / 'outbox'
    require(not outbox.exists(), 'File copied before confirmation.')
    with page.expect_response(origin + '/control/api/save', timeout=10000) as saved:
        form.get_by_role('button', name='导入', exact=True).click(timeout=5000)
    form.wait_for(state='hidden', timeout=5000)
    require(saved.value.ok and saved.value.json().get('ok'), 'Import did not persist.')
    page.get_by_test_id('host-resource').get_by_role('button', name=source.name, exact=True).wait_for(timeout=5000)
    copies = list(outbox.rglob(source.name))
    require(len(copies) == 1 and copies[0].read_bytes() == source.read_bytes() == contents,
            'Native file drop contents mismatch.')
    evidence['fileDrop'] = {'input': 'Shell IDataObject / DoDragDrop', 'confirmedCopyBytes': len(contents)}
    print('Native file drop:', json.dumps(evidence['fileDrop']), flush=True)


def check_management(proc, pair, page, origin, receipt, evidence):
    # Exercise the actual target=_blank link. Capture neither credentials nor
    # browser UI. A successful ShellExecute is not proof of browser rendering.
    page.get_by_role('button', name='设置', exact=True).click(timeout=5000)
    form = page.get_by_role('dialog', name='设置', exact=True)
    form.get_by_role('button', name='访问方式', exact=True).click(timeout=5000)
    form.get_by_role('radio', name='账号登录', exact=True).locator('..').click(timeout=5000)
    form.get_by_role('switch', name='允许浏览器登录管理员账号', exact=True).check(timeout=5000)
    form.get_by_label('管理员密码', exact=True).fill(secrets.token_hex(24), timeout=5000)
    form.get_by_role('button', name='网络', exact=True).click(timeout=5000)
    form.get_by_role('switch', name='自动选择网络', exact=True).uncheck(timeout=5000)
    form.get_by_label('本机 IP 地址', exact=True).fill('127.0.0.1', timeout=5000)
    with page.expect_response(origin + '/control/api/save', timeout=10000) as saved:
        form.get_by_role('button', name='保存设置', exact=True).click(timeout=5000)
    form.wait_for(state='hidden', timeout=5000)
    with page.expect_response(origin + '/control/api/state', timeout=15000) as poll:
        pass
    state = poll.value.json()
    settings = state['settings']
    require(saved.value.ok and not state['running'] and not state['stopping'] and settings['access'] == 'accounts'
            and settings['remoteAdmin'] and not settings['autoHost'] and settings['host'] == '127.0.0.1'
            and control_origin(proc) == origin, 'Refusing non-loopback management check.')
    service = f"http://127.0.0.1:{settings['port']}/"
    start_button(page).click(timeout=5000)
    link = page.get_by_role('link', name='打开管理', exact=True)
    link.wait_for(timeout=10000)
    require(link.evaluate('a => a.href') == service and not receipt.exists(), 'Unexpected management link.')
    document = page.evaluate_handle('document')
    link.click(timeout=5000, no_wait_after=True)
    wait_for(proc, lambda: receipt.exists() and receipt.stat().st_size, 'management handoff', timeout=15)
    page.get_by_role('button', name='停止共享', exact=True).click(timeout=5000)
    start_button(page).wait_for(timeout=10000)
    require(receipt.read_text('ascii').splitlines() == [hashlib.sha256(service.encode()).hexdigest() + ' true']
            and document.evaluate('original => original === document') and page.context.pages == [page]
            and windows(proc) == pair and control_origin(proc) == origin, 'Management handoff or window continuity failed.')
    document.dispose()
    evidence['management'] = {'shellExecute': True, 'matchingHandoffs': 1, 'sameWindowAndDocument': True, 'stopped': True}
    print('Management link:', json.dumps(evidence['management']), flush=True)


def measure_loopback(exe, data, output, playwright, evidence):
    # New, empty smoke profile only. Never capture the account credentials.
    data.mkdir()
    receipt = data.parent / 'open-receipt'
    env = dict(os.environ, FTD_SMOKE_DIRECTORY='1', FTD_SMOKE_OPEN_RECEIPT=str(receipt))
    proc = subprocess.Popen([exe, '-data', data], env=env, stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        pair = wait_for(proc, lambda: windows(proc), 'interaction HWNDs', 45)
        origin = control_origin(proc)
        page, _ = connect_renderer(proc, data / 'private' / 'WebView2', playwright, origin, evidence)
        page.get_by_role('button', name='设置', exact=True).click(timeout=15000)
        dialog = page.get_by_role('dialog', name='设置', exact=True)
        auto = dialog.get_by_role('switch', name='自动选择网络', exact=True)
        auto.uncheck(timeout=5000)
        local = dialog.get_by_role('group', name='本机网络地址').get_by_role('button', name=re.compile(r'^127\.0\.0\.1\s*仅本机$'))
        local.click(timeout=5000)
        require(not auto.is_checked() and local.get_attribute('aria-pressed') == 'true'
                and dialog.get_by_role('textbox', name='本机 IP 地址').input_value() == '127.0.0.1',
                'Loopback selection not confirmed.')
        save = dialog.get_by_role('button', name='保存设置', exact=True).element_handle(timeout=5000)
        probe = save.evaluate_handle(WATCH_SAVE)
        save.click(timeout=5000)
        dialog.wait_for(state='hidden', timeout=5000)
        page.wait_for_function('probe => probe.ms !== null', arg=probe, timeout=5000)
        evidence['loopbackSave'] = {
            'measurement': 'Single trusted save click to first rAF with dialog closed, stopped status and visible local-only heading; not animation end or display paint.',
            'sampleMs': probe.evaluate('probe => probe.ms'),
        }
        probe.dispose()
        save.dispose()
        (output / 'scales.json').write_text(json.dumps(evidence, indent=2), encoding='utf-8')
        region = page.get_by_role('region', name='局域网共享', exact=True)
        stopped = region.get_by_role('heading', name='开启后仅本机可访问', exact=True)
        timing = evidence['loopbackClicks'] = {
            'measurement': 'Trusted input event timestamps to first visible changed status / final status with enabled action at rAF, not display paint or animation end. State and socket checks outside timing.',
            'reducedMotion': page.evaluate("matchMedia('(prefers-reduced-motion: reduce)').matches"),
            'start': [], 'stop': [],
        }
        for _ in range(3):
            stopped.wait_for(state='visible', timeout=5000)
            # Observe a fresh regular poll *after* the saved UI appeared. startLocked
            # binds this exact IPv4 address only when the visitor profile has autoHost off.
            with page.expect_response(origin + '/control/api/state', timeout=15000) as poll:
                pass
            state = poll.value.json() if poll.value.ok else {}
            settings = state.get('settings', {})
            port = settings.get('port')
            require(state.get('running') is False and state.get('stopping') is False and not state.get('error')
                    and settings.get('mode') == 'quick' and settings.get('access') == 'open'
                    and settings.get('autoHost') is False and settings.get('host') == '127.0.0.1'
                    and type(port) is int and 0 < port <= 65535 and stopped.is_visible()
                    and control_origin(proc) == origin, 'Refusing to start without saved loopback-only state.')
            for action, name in (('start', '开启共享'), ('stop', '停止共享')):
                starting = action == 'start'
                button = region.get_by_role('button', name=name, exact=True).element_handle(timeout=5000)
                probe = button.evaluate_handle(WATCH_CLICK, starting)
                button.click(timeout=5000)
                sample = probe.evaluate('probe => probe.result')
                probe.dispose()
                button.dispose()
                require(sample, 'Missing real click or visible completion.')
                if starting:
                    addresses = listeners(psutil.Process(proc.pid))
                    require(len(addresses) == 2 and {f'http://{a.ip}:{a.port}' for a in addresses}
                            == {origin, f'http://127.0.0.1:{port}'} and region.get_by_role(
                                'heading', name='仅本机可访问', exact=True).is_visible(), 'Unexpected sharing listener.')
                else:
                    require(control_origin(proc) == origin and stopped.is_visible(), 'Sharing did not stop.')
                timing[action].append(sample)
            (output / 'scales.json').write_text(json.dumps(evidence, indent=2), encoding='utf-8')
        print('Loopback button timing:', json.dumps(timing), flush=True)
        check_inbox(proc, page, origin, data, state, output, evidence)
        try:
            check_directory_drop(proc, pair[0], page, origin, data, settings['resources'], output, evidence)
            check_send_file(exe, proc, pair, page, origin, data, settings['resources'], output, evidence)
            check_shell_file(proc, pair[0], page, origin, data, evidence)
        finally:
            if proc.poll() is None and not page.get_by_role('dialog').count():
                check_management(proc, pair, page, origin, receipt, evidence)
        require('management' in evidence, 'No management handoff result.')
        quit_from_tray(proc, pair)
    finally:
        (output / 'scales.json').write_text(json.dumps(evidence, indent=2), encoding='utf-8')
        if proc.poll() is None:
            proc.kill()
            proc.wait()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('exe', type=Path)
    parser.add_argument('--render', action='store_true')
    args = parser.parse_args()
    require(user.SetThreadDpiAwarenessContext(-4), 'Cannot measure physical window dimensions.')
    runner = Path(os.environ['RUNNER_TEMP'])
    variant = 'instrumented' if args.render else 'release'
    output = runner / 'window-evidence' / variant
    output.mkdir(parents=True)
    exe = args.exe.resolve(strict=True)
    driver = nullcontext()
    if args.render:
        require(exe == runner.resolve() / 'window-smoke.exe' and not exe.samefile(os.environ['EXE']),
                'Only the dedicated smoke build may use CDP.')
        from playwright.sync_api import sync_playwright
        driver = sync_playwright()
    with tempfile.TemporaryDirectory(dir=runner, ignore_cleanup_errors=True) as root, driver as pw:
        def run_window(data, menu_evidence=None):
            def launch():
                return subprocess.Popen([exe, '-data', data], stdin=subprocess.DEVNULL,
                                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

            proc = launch()
            try:
                return exercise(proc, launch, data / 'private' / 'WebView2', output, pw, menu_evidence=menu_evidence)
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait()

        evidence = run_window(Path(root) / 'data')
        if args.render:
            exercise_first_run(exe, Path(root).resolve() / 'portable', output, pw, evidence)
            measure_loopback(exe, Path(root) / 'interaction', output, pw, evidence)
        # Keep all independent evidence even if the runner's menu provider is unavailable.
        run_window(Path(root) / 'menu', menu_evidence=evidence)
        if args.render:
            require(evidence['settingsClicks']['status'] == 'complete', 'Incomplete settings click observations.')
    print(f'{variant}: native HWND reuse and tray quit passed.')


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        # Tool errors may include the launch URL, DOM text, or a profile path.
        lines = [frame.lineno for frame in traceback.extract_tb(exc.__traceback__) if frame.filename == __file__]
        raise SystemExit(f'Window smoke failed: {type(exc).__name__}, script lines {lines}') from None
