"""Loopback fault injection and single-connection soak against the embedded desktop."""

from contextlib import closing
import http.client
import json
import os
from pathlib import Path
import runpy
import secrets
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time
import urllib.parse


SMOKE = runpy.run_path(str(Path(__file__).resolve().parents[2] / 'scripts/smoke-desktop.py'))
Client, free_port = SMOKE['Client'], SMOKE['free_port']
NAME = 'soak.bin'
PREFIX = b'\x9a' * (64 * 1024)  # Exceed request prefetch before pausing the sender.
SLICE = 4096
INTERVAL = 2
PHASE = 'startup'


def stage(name):
    global PHASE
    PHASE = name
    print(f'- {name}', flush=True)


def require(condition):
    if not condition:
        raise AssertionError


def until(check):
    deadline = time.monotonic() + 15
    while not check():
        if time.monotonic() >= deadline:
            raise TimeoutError
        time.sleep(0.1)


def chunk(index):
    return index.to_bytes(4, 'big') * (SLICE // 4)


def control(proc):
    url = urllib.parse.urlsplit(proc.stdout.readline(4096).decode().strip())
    require(url.scheme == 'http' and url.hostname == '127.0.0.1' and url.path == '/control')
    desk = Client(f'http://127.0.0.1:{url.port}')
    require(b'id="app"' in desk.call('/control', binary=True))
    key = urllib.parse.parse_qs(url.fragment)['key'][0]
    session = desk.call('/control/api/exchange', {'key': key})['session']
    desk.headers['Authorization'] = 'Bearer ' + session
    return desk


def exercise(desk, root, duration):
    port = free_port()
    api = Client(f'http://127.0.0.1:{port}')
    state = desk.call('/control/api/state')
    inbox = root / 'profile' / 'desk-inbox'
    require(state['settings']['access'] == 'open' and Path(state['inbox']) == inbox)
    desk.call('/control/api/save', {**state['settings'], 'host': '127.0.0.1', 'autoHost': False, 'port': port})
    desk.call('/control/api/start', {})
    state = desk.call('/control/api/state')
    target = state['settings']['resources'][0]
    require(target['id'] == 'inbox' and Path(target['path']) == inbox)
    link = desk.call('/control/api/link', {'id': 'inbox', 'kind': 'upload', 'expected': target,
                                           'managementId': state['managementId']})['path']
    share = '/t/' + link.split('/')[-1]
    count = duration // INTERVAL
    size = len(PREFIX) + count * SLICE
    operation_id = secrets.token_hex(16)

    def quota(uses, uploaded):
        info = api.call(share + '/info')
        require(info['valid'] and info['type'] == 'upload')
        require((info['uses'], info['uploadedBytes']) == (uses, uploaded))

    def receipt(lease, expected=200):
        return api.call('/t/upload-operation', expected=expected,
                        headers={'Authorization': 'Bearer ' + lease['operationToken']})

    def begin(conn):
        lease = api.call(share + '/upload-lease', {
            'fileName': NAME, 'fileSize': size, 'operationId': operation_id,
        })
        require(lease['rawUploadUrl'] == '/t/upload-raw-by-lease')
        require(receipt(lease)['state'] == 'ready')
        conn.putrequest('POST', lease['rawUploadUrl'])
        conn.putheader('Authorization', 'Bearer ' + lease['lease'])
        conn.putheader('Content-Type', 'application/octet-stream')
        conn.putheader('Content-Length', str(size))
        conn.putheader('Connection', 'close')
        conn.endheaders(PREFIX)
        # Never let HTTPConnection silently open a second socket mid-request.
        conn.auto_open = False
        until(lambda: desk.call('/control/api/state')['active'] == 1)
        require(receipt(lease)['state'] == 'uploading')
        quota(1, size)
        until(lambda: any(p.stat().st_size > 0 for p in inbox.glob('.upload-*.tmp')))
        require(not (inbox / NAME).exists())
        return lease

    stage('Confirm admission, temporary write and full quota reservation')
    quota(0, 0)
    with closing(http.client.HTTPConnection('127.0.0.1', port, timeout=15)) as conn:
        first = begin(conn)
        stage('Reset TCP mid-body; check failed receipt, refund and cleanup')
        conn.sock.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack('ii', 1, 0))
    until(lambda: receipt(first)['state'] == 'failed')
    quota(0, 0)
    until(lambda: desk.call('/control/api/state')['active'] == 0 and not any(inbox.iterdir()))

    stage(f'Retry the same operation on one connection for {duration} seconds')
    with closing(http.client.HTTPConnection('127.0.0.1', port, timeout=15)) as conn:
        lease = begin(conn)
        receipt(first, expected=401)
        start = time.monotonic()
        previous_size = 0
        for index in range(1, count + 1):
            elapsed = index * INTERVAL
            time.sleep(max(0, start + elapsed - time.monotonic()))
            if elapsed == duration - 10:
                stage('Drain while uploading; reject a new request with HTTP 503')
                desk.call('/control/api/stop', {})
                receipt(lease, expected=503)
            if elapsed >= duration - 10 or elapsed % (60 if duration > 60 else 10) == 0:
                status = desk.call('/control/api/state')
                require(status['active'] == 1 and status['stopping'] == (elapsed >= duration - 10))
                require(not (inbox / NAME).exists())
                if not status['stopping']:
                    # The public link expires during the long run. In-flight
                    # operation status must remain available independently.
                    require(status['running'] and receipt(lease)['state'] == 'uploading')
                    partial, = inbox.glob('.upload-*.tmp')
                    written = partial.stat().st_size
                    require(previous_size < written < size)
                    previous_size = written
                    print(f'- In flight: {elapsed}s, {written} bytes staged', flush=True)
            conn.send(chunk(index))
        with conn.getresponse() as response:
            require(response.status == 200)
            result = json.loads(response.read(65536))
            require(result['ok'] and result['uploaded'] == 1 and result['fileName'] == NAME)
            require(result['files'][0]['size'] == size)

    stage('Check drain completion and exact file contents')

    def stopped():
        state = desk.call('/control/api/state')
        require(not state.get('error'))
        return not state['running'] and not state['stopping'] and state['active'] == 0

    until(stopped)
    require(list(inbox.iterdir()) == [inbox / NAME])
    with (inbox / NAME).open('rb') as saved:
        require(saved.read(len(PREFIX)) == PREFIX)
        for index in range(1, count + 1):
            require(saved.read(SLICE) == chunk(index))
        require(not saved.read(1))
    print(f'- Verified {size} bytes; no duplicate or temporary file', flush=True)


def timed_out(*_):
    raise TimeoutError


def main():
    executable = Path(sys.argv[1]).resolve(strict=True)
    duration = {'short': 60, 'long': 7500}[sys.argv[2]]
    signal.signal(signal.SIGALRM, timed_out)
    with tempfile.TemporaryDirectory(prefix='desktop-soak-', dir=os.environ['TMPDIR']) as work:
        root = Path(work).resolve()
        require(shutil.disk_usage(root).free >= 2 << 30)
        proc = subprocess.Popen([str(executable), '-no-open', '-data', str(root / 'profile')],
                                cwd=root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL)
        try:
            signal.alarm(30)
            desk = control(proc)
            signal.alarm(duration + 120)
            exercise(desk, root, duration)
            stage('Quit desktop')
            desk.call('/control/api/quit', {})
            require(proc.wait(timeout=20) == 0)
        finally:
            signal.alarm(0)
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=10)
            if proc.stdout is not None:
                proc.stdout.close()


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        # Keep capability-bearing URLs, response bodies and process logs private.
        print(f'- FAILED: {PHASE} ({type(exc).__name__})', flush=True)
        sys.exit(1)
    print('- PASS', flush=True)
