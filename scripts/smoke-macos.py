"""Exercise a disposable account profile in the macos_smoke WebKit build."""
import os
from pathlib import Path
import runpy
import secrets
import select
import subprocess
import sys
import tempfile

desktop = runpy.run_path(str(Path(__file__).with_name('smoke-desktop.py')))
complete = b'Mac window: one handoff, same document and one WebView window across five further samples'


def prepare(exe, root, port):
    # Use the existing control client; never print its startup URL or session.
    with subprocess.Popen([exe, '-no-open', '-data', root / 'profile'], cwd=root,
                          stdin=subprocess.DEVNULL, stdout=subprocess.PIPE) as proc:
        try:
            if proc.stdout is None or not select.select([proc.stdout], [], [], 20)[0]:
                raise TimeoutError('Mac window: initial control process did not respond')
            desk = desktop['control_client'](proc.stdout)
            settings = desk.call('/control/api/profile?mode=server')
            desk.call('/control/api/save', {**settings, 'host': '127.0.0.1', 'autoHost': False,
                      'port': port, 'username': 'admin', 'password': secrets.token_hex(24),
                      'remoteAdmin': True, 'resources': []})
            state = desk.call('/control/api/state')
            saved = state['settings']
            assert saved['host'] == '127.0.0.1' and not saved['autoHost'] and saved['port'] == port
            assert not state['running'] and saved['remoteAdmin'] and saved['access'] == 'accounts'
            desk.call('/control/api/quit', {})
            if proc.wait(timeout=15) != 0:
                raise RuntimeError('Mac window: profile preparation did not exit cleanly')
        finally:
            if proc.poll() is None:
                proc.kill()


def exercise(exe, root, port, screenshot):
    output = b''
    try:
        proc = subprocess.run([exe, '-data', root / 'profile'],
                              cwd=root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              env={**os.environ, 'FTD_MAC_SMOKE_ORIGIN': f'http://127.0.0.1:{port}/'},
                              timeout=55, check=False)
        output = proc.stdout
        proc.check_returncode()
        assert output.splitlines().count(complete) == 1
    except subprocess.TimeoutExpired as expired:
        output = expired.stdout or b''
        raise
    finally:
        for line in output.splitlines():
            if line.startswith(b'Mac window: '):
                print(line.decode(), flush=True)
        image = root / 'management.png'
        if image.is_file() and image.read_bytes().startswith(b'\x89PNG\r\n\x1a\n'):
            image.rename(screenshot)
        else:
            print('Mac window: no management snapshot captured', flush=True)
    assert screenshot.is_file()


if __name__ == '__main__':
    scratch = Path(os.environ['RUNNER_TEMP'])
    with tempfile.TemporaryDirectory(prefix='mac-window-', dir=scratch) as work:
        root = Path(work).resolve()
        port = desktop['free_port']()
        prepare(Path(sys.argv[1]).resolve(strict=True), root, port)
        exercise(Path(sys.argv[2]).resolve(strict=True), root, port, scratch / 'mac-management.png')
