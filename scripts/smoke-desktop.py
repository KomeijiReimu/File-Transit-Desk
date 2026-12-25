"""Run the actual release candidate in an empty working directory, on loopback only."""

import http.cookiejar
import json
import os
from pathlib import Path
import secrets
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


def check(executable, root, port, password, guest, restart):
    proc = subprocess.Popen([str(executable), '-no-open', '-data', str(root / 'profile')],
                            stdout=subprocess.PIPE, cwd=root, stdin=subprocess.DEVNULL)
    assert proc.stdout is not None
    try:
        first = proc.stdout.readline().decode().strip()
        url = urllib.parse.urlsplit(first)
        assert url.hostname == '127.0.0.1' and url.path == '/control' and not url.query
        key = urllib.parse.parse_qs(url.fragment)['key'][0]
        desk = Client(f'http://{url.netloc}')
        assert b'id="app"' in desk.call('/control', binary=True)
        desk.call('/control/api/state', expected=401)
        session = desk.call('/control/api/exchange', {'key': key})['session']
        desk.call('/control/api/exchange', {'key': key}, expected=401)
        desk.headers['Authorization'] = 'Bearer ' + session
        state = desk.call('/control/api/state')
        assert not state['running'] and not state['stopping']
        folder = root / 'files'
        payload = b'File Transit Desk\0\x01\xff'
        api = Client(f'http://127.0.0.1:{port}')
        if not restart:
            assert state['settings']['mode'] == 'quick'
            desk.call('/control/api/save', {**state['settings'], 'port': port})
            desk.call('/control/api/start', {})
            api.call('/api/auth/options', expected=404)
            api.call('/control', expected=404)
            share = desk.call('/control/api/link', {'id': 'inbox', 'kind': 'upload'})['path']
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
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=10)
        proc.stdout.close()


if __name__ == '__main__':
    executable = Path(sys.argv[1]).resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix='desk-smoke-', dir=os.getenv('RUNNER_TEMP')) as work:
        args = executable, Path(work).resolve(), free_port(), 'Adm1!' + secrets.token_hex(), 'G2!' + secrets.token_hex()
        check(*args, restart=False)
        check(*args, restart=True)
