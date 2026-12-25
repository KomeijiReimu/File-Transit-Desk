"""Check the release HWNDs; --render is exclusively for the windows_smoke build."""

import argparse
import base64
from contextlib import nullcontext
import ctypes as C
from ctypes import wintypes as W
import io
import json
import os
from pathlib import Path
import re
import shutil
from statistics import median
import subprocess
import sys
import tempfile
import time
import traceback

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
user.GetClientRect.argtypes = [W.HWND, C.POINTER(W.RECT)]
user.GetWindowRect.argtypes = [W.HWND, C.POINTER(W.RECT)]
user.SetWindowPos.argtypes = [W.HWND, W.HWND, C.c_int, C.c_int, C.c_int, C.c_int, W.UINT]
user.PostMessageW.argtypes = [W.HWND, W.UINT, W.WPARAM, W.LPARAM]
user.SendMessageTimeoutW.argtypes = [W.HWND, W.UINT, W.WPARAM, W.LPARAM, W.UINT, W.UINT, C.c_void_p]
user.SetThreadDpiAwarenessContext.argtypes = [C.c_void_p]
user.SetThreadDpiAwarenessContext.restype = C.c_void_p
for fn in (user.GetDpiForWindow, user.IsIconic, user.IsZoomed, user.IsWindowVisible, user.IsWindow):
    fn.argtypes = [W.HWND]

WM_CLOSE = 0x10
WM_SYSCOMMAND, SC_MINIMIZE = 0x112, 0xF020
SC_MAXIMIZE, SC_RESTORE = 0xF030, 0xF120
TRAY_CLICK = (0x8001, 1, 0x202)  # windows_tray_windows.go: icon 1, WM_LBUTTONUP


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


def windows(proc):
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
    if main and tray:
        return main[0], tray[0]


def post(proc, hwnd, message, w=0, l=0):
    require(owned(proc, hwnd) and user.PostMessageW(hwnd, message, w, l), 'Window message failed.')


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
    allowed = {proc.pid, *(host.pid for host in hosts)}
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
        if pid.value not in allowed or not user.IsWindowVisible(hwnd):
            continue
        if (user.GetWindowRect(hwnd, C.byref(surface))
                and abs(surface.right - surface.left - client.right) <= 3
                and abs(surface.bottom - surface.top - client.bottom) <= 3
                and user.SendMessageTimeoutW(hwnd, 0, 0, 0, 2, 2000, None)):
            return True
    return False


def webview_endpoint(proc, profile):
    # Use only the fresh profile's random port, never scan ports or attach to a browser.
    for marker in profile.rglob('DevToolsActivePort'):
        lines = marker.read_text(encoding='ascii').splitlines()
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
    button.click(trial=True, timeout=5000)
    require(button.evaluate(BUTTON_HIT, timeout=5000), 'Start sharing button is not actionable in the visible WebView2.')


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
    endpoint = wait_for(proc, lambda: webview_endpoint(proc, profile), 'owned WebView2 endpoint', 45)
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
    for first in (True, False):
        label = 'first-run' if first else 'portable-restart'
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
                profile = data / 'private' / 'WebView2'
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
                dialog.get_by_role('button', name='继续', exact=True).click(timeout=5000)
                dialog.wait_for(state='hidden', timeout=15000)
            # On cold restart do not dismiss anything. The saved location must open directly.
            render(output, label)
            check_no_auth_setup(page)
            require(page.get_by_role('status').filter(has_text='未开启').is_visible()
                    and control_origin(proc) == origin and windows(proc) == pair,
                    'Expected a stopped home screen on the original control HWND.')
            saved = json.loads(marker.read_text(encoding='utf-8'))
            location = json.loads((data / 'private' / '.storage.json').read_text(encoding='utf-8'))
            require(saved['path'] == 'data' and Path(location['path']) == data
                    and saved['id'] == location['id'] and re.fullmatch('[0-9a-f]{32}', saved['id'])
                    and (first or remembered == saved), 'Portable location was not preserved.')
            remembered = saved
            quit_from_tray(proc, pair)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
    print('Portable default, stopped home without account setup and remembered cold restart passed.')


def exercise(proc, launch, profile, output, playwright):
    pair = wait_for(proc, lambda: windows(proc), 'native control and tray HWNDs', 45)
    main, tray = pair

    def state(expected):
        require(windows(proc) == pair, 'Control or tray HWND was lost or replaced.')
        if not user.IsWindowVisible(main):
            return expected == 'hidden'
        return expected == ('minimized' if user.IsIconic(main) else 'visible')

    wait_for(proc, lambda: state('visible'), 'visible native control')
    origin = control_origin(proc)
    dpi = user.GetDpiForWindow(main)
    require(dpi, 'Missing native window DPI.')
    evidence = {'windowDpi': dpi, 'windowDpiSource': 'Windows GetDpiForWindow', 'webview2': {}}
    render = None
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
            wait_for(proc, lambda: release_surface(proc, main, profile), 'responsive native WebView2 child')
            dimensions = {}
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

    samples, dom_hits, actionable = [], [], []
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
            probe_start_button(button)
            actionable.append(round((time.perf_counter_ns() - started) / 1_000_000, 3))
            dom_hits.append(round((dom_ready - started) / 1_000_000, 3))
            evidence['warmDomHit'] = {
                'measurement': 'Tray click to first observed visible enabled DOM center hit after HWND ready; includes polling and driver round trips, not trial or first paint',
                'samplesMs': dom_hits, 'p50Ms': median(dom_hits), 'maxMs': max(dom_hits),
            }
            evidence['warmActionable'] = {
                'measurement': 'Tray click to WebView2 start button trial and center hit test, including probe overhead; no click or screenshot',
                'samplesMs': actionable, 'p50Ms': median(actionable), 'maxMs': max(actionable),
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
    quit_from_tray(proc, pair)
    return evidence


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
        profile = Path(root) / 'data' / 'private' / 'WebView2'

        def launch():
            return subprocess.Popen([exe, '-data', Path(root) / 'data'], stdin=subprocess.DEVNULL,
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        proc = launch()
        try:
            evidence = exercise(proc, launch, profile, output, pw)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
        if args.render:
            exercise_first_run(exe, Path(root).resolve() / 'portable', output, pw, evidence)
    print(f'{variant}: native HWND reuse and tray quit passed.')


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        # Tool errors may include the launch URL, DOM text, or a profile path.
        lines = [frame.lineno for frame in traceback.extract_tb(exc.__traceback__) if frame.filename == __file__]
        raise SystemExit(f'Window smoke failed: {type(exc).__name__}, script lines {lines}') from None
