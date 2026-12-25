"""Run the actual release candidate in an empty working directory, on loopback only."""

from contextlib import contextmanager
import http.cookiejar
import json
import os
from pathlib import Path
import secrets
import select
import signal
import socket
import subprocess
import sys
import tempfile
import time
from typing import Any
import urllib.error
import urllib.parse
import urllib.request


class Client:
    def __init__(self, origin):
        self.origin = origin
        self.headers = {'Origin': origin}
        self.http = urllib.request.build_opener(
            urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))

    def call(self, path, body=None, headers=None, expected=200, binary=False) -> Any:
        fields = {**self.headers, **(headers or {})}
        if body is not None and not isinstance(body, bytes):
            fields['Content-Type'] = 'application/json'
            body = json.dumps(body).encode()
        request = urllib.request.Request(self.origin + path, body, fields)
        try:
            response = self.http.open(request, timeout=15)
        except urllib.error.HTTPError as err:
            response = err
        with response:
            if response.status != expected:
                # Never log URLs carrying capability tokens, sessions or passwords.
                route = '/t/…' if path.startswith('/t/') else path.split('?')[0]
                raise RuntimeError(f'{route}: expected {expected}, received {response.status}')
            data = response.read()
            if binary or expected >= 400:
                return data
            return json.loads(data)


def free_port():
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        return listener.getsockname()[1]


def control_client(stream):
    if sys.platform == 'linux' and not select.select([stream], [], [], 20)[0]:
        raise RuntimeError('Local control did not start')
    url = urllib.parse.urlsplit(stream.readline().decode().strip())
    assert url.hostname == '127.0.0.1' and url.path == '/control' and not url.query
    key = urllib.parse.parse_qs(url.fragment)['key'][0]
    desk = Client(f'http://{url.netloc}')
    assert b'id="app"' in desk.call('/control', binary=True)
    desk.call('/control/api/state', expected=401)
    session = desk.call('/control/api/exchange', {'key': key})['session']
    desk.call('/control/api/exchange', {'key': key}, expected=401)
    desk.headers['Authorization'] = 'Bearer ' + session
    return desk


def check(executable, root, port, password, guest, restart):
    proc = subprocess.Popen([str(executable), '-no-open', '-data', str(root / 'profile')],
                            stdout=subprocess.PIPE, cwd=root, stdin=subprocess.DEVNULL)
    assert proc.stdout is not None
    desk = None
    try:
        desk = control_client(proc.stdout)
        state = desk.call('/control/api/state')
        assert not state['running'] and not state['stopping']
        folder = root / 'files'
        payload = b'File Transit Desk\0\x01\xff'
        api = Client(f'http://127.0.0.1:{port}')
        if not restart:
            assert state['settings']['mode'] == 'quick'
            desk.call('/control/api/save', {**state['settings'], 'port': port})
            desk.call('/control/api/start', b'{', {'Content-Type': 'application/json'}, expected=400)
            assert not desk.call('/control/api/state')['running']
            desk.call('/control/api/start', {})
            api.call('/api/auth/options', expected=404)
            api.call('/control', expected=404)
            link = {'id': 'inbox', 'kind': 'upload'}
            desk.call('/control/api/link', link, expected=409)
            selected = state['settings']['resources'][0]
            desk.call('/control/api/link', {**link, 'expected': {**selected, 'path': str(folder)}}, expected=409)
            share = desk.call('/control/api/link', {**link, 'expected': selected})['path']
            info = api.call('/t/' + share.split('/')[-1] + '/info')
            assert info['type'] == 'upload'
            desk.call('/control/api/stop', {})
            for _ in range(100):
                state = desk.call('/control/api/state')
                if not state['running'] and not state['stopping']:
                    break
                time.sleep(0.1)
            else:
                raise RuntimeError('quick share did not drain')
            folder.mkdir()
            profile = desk.call('/control/api/profile?mode=server')
            resource = dict(id='docs', name='文档', type='directory', path=str(folder),
                            allowDownload=True, allowUpload=True)
            desk.call('/control/api/save', {**profile, 'host': '127.0.0.1', 'port': port,
                      'username': 'admin', 'password': password, 'guestPassword': guest,
                      'resources': [resource]})
        state = desk.call('/control/api/state')
        assert state['settings']['mode'] == 'server' and state['adminConfigured']
        assert password not in str(state) and guest not in str(state)
        desk.call('/control/api/start', {})
        assert b'id="app"' in api.call('/files', binary=True)
        api.call('/control/api/state', expected=404)
        login = api.call('/api/auth/admin-login', {'username': 'admin', 'password': password})
        assert login['role'] == 'admin' and login['sessionBinding']
        login = api.call('/api/auth/account-login', {'username': 'guest', 'password': guest})
        api.headers['X-Session-Binding'] = login['sessionBinding']
        if not restart:
            lease = api.call('/api/files/upload-lease', {'dirId': 'docs', 'path': '',
                             'fileName': 'hello.txt', 'fileSize': len(payload),
                             'operationId': secrets.token_hex(16)})
            api.call(lease['rawUploadUrl'], payload, {'Authorization': 'Bearer ' + lease['lease'],
                     'Content-Type': 'application/octet-stream'})
            assert (folder / 'hello.txt').read_bytes() == payload
            receipt = api.call('/t/upload-operation', headers={'Authorization': 'Bearer ' + lease['operationToken']})
            assert receipt['state'] == 'completed' and receipt['fileName'] == 'hello.txt'
        download = api.call('/api/files/download-lease', {'dirId': 'docs', 'path': 'hello.txt'})
        assert api.call(download['url'], binary=True) == payload
        assert api.call(download['url'], headers={'Range': 'bytes=2-7'}, expected=206, binary=True) == payload[2:8]
        desk.call('/control/api/quit', {})
        assert proc.wait(timeout=20) == 0
        print('Restart and Range passed.' if restart else 'Local control, quick link, SQLite and file round trip passed.')
    except (ConnectionError, TimeoutError, urllib.error.URLError):
        # Never replay a mutation after losing its response. Capture only
        # lifecycle flags, not the control URL, credentials or profile.
        code = proc.poll()
        print(f'Desktop connection lost: restart={restart}, exit={code}', file=sys.stderr)
        if code is None and desk is not None:
            try:
                current = desk.call('/control/api/state')
                print(f'Control reachable: running={current["running"]}, stopping={current["stopping"]}', file=sys.stderr)
            except Exception as diagnostic:
                print(f'Control state unavailable: {type(diagnostic).__name__}', file=sys.stderr)
        raise
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=10)
        proc.stdout.close()


def check_headless(executable, root):
    import pty
    import termios

    @contextmanager
    def launch(mode, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL):
        # No terminal transcript, launch URL or server output belongs in CI logs.
        errors = subprocess.STDOUT if mode == '-init' else subprocess.DEVNULL
        with subprocess.Popen([str(executable), '-data', str(root / 'profile'), mode], cwd=root,
                              stdin=stdin, stdout=stdout, stderr=errors) as proc:
            try:
                yield proc
                if proc.wait(timeout=20) != 0:
                    raise RuntimeError(f'{mode} did not exit cleanly')
            finally:
                if proc.poll() is None:
                    proc.kill()

    username, password = 'cli-admin', 'Adm1!' + secrets.token_hex()
    master, slave = pty.openpty()
    try:
        attrs = termios.tcgetattr(slave)
        attrs[3] &= ~termios.ECHO
        termios.tcsetattr(slave, termios.TCSANOW, attrs)
        with launch('-init', slave, slave) as proc:
            # The CLI mixes buffered line input and terminal password input.
            # Wait for each complete prompt before sending exactly one line.
            for label, value in [('监听 IP', '127.0.0.1'), ('管理员账号', username),
                                 ('新管理员密码', password), ('保存长期服务设置', 'yes')]:
                deadline = time.monotonic() + 20
                prompt = b''
                while not prompt.endswith('：'.encode()):
                    remaining = deadline - time.monotonic()
                    if remaining <= 0 or proc.poll() is not None or len(prompt) > 65536:
                        raise RuntimeError(f'-init did not prompt for {label}')
                    if select.select([master], [], [], min(remaining, 0.5))[0]:
                        prompt += os.read(master, 4096)
                if label.encode() not in prompt:
                    raise RuntimeError(f'Unexpected -init prompt; expected {label}')
                os.write(master, (value + '\n').encode())
    finally:
        os.close(master)
        os.close(slave)

    # Change only the service port, preserving the credential set by -init.
    # Leave quick as the last GUI selection before both headless launches.
    with launch('-no-open', stdout=subprocess.PIPE) as proc:
        desk = control_client(proc.stdout)
        profile = desk.call('/control/api/profile?mode=server')
        assert profile['username'] == username and profile['host'] == '127.0.0.1'
        port = free_port()
        desk.call('/control/api/save', {**profile, 'port': port})
        quick = desk.call('/control/api/profile?mode=quick')
        desk.call('/control/api/save', {**quick, 'port': port})
        desk.call('/control/api/quit', {})

    for _ in range(2):
        with launch('-serve') as proc:
            api = Client(f'http://127.0.0.1:{port}')
            deadline = time.monotonic() + 20
            while True:
                if proc.poll() is not None or time.monotonic() >= deadline:
                    raise RuntimeError('-serve did not become ready')
                try:
                    ready = api.call('/api/health/ready')
                    break
                except (urllib.error.URLError, ConnectionError):
                    time.sleep(0.1)
            assert ready['ok'] and ready['ready']
            login = api.call('/api/auth/admin-login', {'username': username, 'password': password})
            assert login['role'] == 'admin' and login['name'] == username and login['sessionBinding']
            proc.send_signal(signal.SIGTERM)

    with launch('-no-open', stdout=subprocess.PIPE) as proc:
        desk = control_client(proc.stdout)
        settings = desk.call('/control/api/state')['settings']
        assert settings['mode'] == 'quick' and settings['port'] == port
        desk.call('/control/api/quit', {})
    print('Interactive initialization, headless restart, SIGTERM and GUI mode preservation passed.')


if __name__ == '__main__':
    executable = Path(sys.argv[1]).resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix='desk-smoke-', dir=os.getenv('RUNNER_TEMP')) as work:
        args = executable, Path(work).resolve(), free_port(), 'Adm1!' + secrets.token_hex(), 'G2!' + secrets.token_hex()
        check(*args, restart=False)
        check(*args, restart=True)
    if sys.platform == 'linux':
        with tempfile.TemporaryDirectory(prefix='desk-cli-', dir=os.getenv('RUNNER_TEMP')) as work:
            check_headless(executable, Path(work).resolve())
