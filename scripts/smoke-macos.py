"""Exercise a disposable account profile in the macos_smoke WebKit build."""
import os
from pathlib import Path
import plistlib
import runpy
import secrets
import select
import shutil
import subprocess
import sys
import tempfile

desktop = runpy.run_path(str(Path(__file__).with_name('smoke-desktop.py')))
complete = b'Mac window: both links delivered once, update closed and sharing stopped in the original window'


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


def smoke_bundle(release, smoke, root):
    # Recreate only the packaged layout. Never overwrite a signed executable
    # or copy the release's signature into the disposable bundle.
    source = release.parents[1]
    info = plistlib.loads((source / 'Info.plist').read_bytes())
    info['CFBundleIdentifier'] += '.smoke.' + secrets.token_hex(8)
    app = root / 'FileTransitDeskSmoke.app'
    contents = app / 'Contents'
    (contents / 'MacOS').mkdir(parents=True)
    (contents / 'Info.plist').write_bytes(plistlib.dumps(info))
    shutil.copytree(source / 'Resources', contents / 'Resources')
    shutil.copy(smoke, contents / 'MacOS' / release.name)
    subprocess.run(['/usr/bin/codesign', '--force', '--sign', '-', app],
                   cwd=root, check=True, timeout=15, capture_output=True)
    return app


def exercise(app, root, port, scratch):
    stdout, stderr = root / 'stdout.log', root / 'stderr.log'
    stdout.touch(mode=0o600)
    stderr.touch(mode=0o600)
    done = root / 'exited'
    snapshots = []
    try:
        # LaunchServices owns the GUI process. -W waits for it, but open's
        # return code alone cannot distinguish a crash from a clean shutdown.
        proc = subprocess.run(['/usr/bin/open', '-n', '-W', '--stdout', stdout, '--stderr', stderr,
                               '--env', f'FTD_MAC_SMOKE_ROOT={root}',
                               '--env', f'FTD_MAC_SMOKE_ORIGIN=http://127.0.0.1:{port}/',
                               app, '--args', '-data', root / 'profile'],
                              cwd=root, stdin=subprocess.DEVNULL, capture_output=True, timeout=70)
        if (proc.returncode != 0 or not done.is_file() or done.read_bytes() != b'ok\n'
                or stdout.read_bytes().splitlines().count(complete) != 1):
            raise RuntimeError('Mac window: missing completion or unclean exit')
    except subprocess.TimeoutExpired:
        raise TimeoutError('Mac window: LaunchServices did not finish within 70 seconds') from None
    finally:
        for path, prefix in ((stdout, b'Mac window: '), (stderr, b'Mac window check failed: ')):
            if path.is_file():
                for line in path.read_bytes().splitlines():
                    if line.startswith(prefix):
                        print(line.decode(), flush=True)
        for name in ('management', 'release'):
            image = root / f'{name}.png'
            if image.is_file() and image.read_bytes().startswith(b'\x89PNG\r\n\x1a\n'):
                snapshots.append(image.rename(scratch / f'mac-{name}.png'))
            else:
                print(f'Mac window: no {name} snapshot captured', flush=True)
    if len(snapshots) != 2:
        raise RuntimeError('Mac window: incomplete snapshot evidence')


if __name__ == '__main__':
    scratch = Path(os.environ['RUNNER_TEMP'])
    with tempfile.TemporaryDirectory(prefix='mac-window-', dir=scratch) as work:
        root = Path(work).resolve()
        port = desktop['free_port']()
        release = Path(sys.argv[1]).resolve(strict=True)
        prepare(release, root, port)
        app = smoke_bundle(release, Path(sys.argv[2]).resolve(strict=True), root)
        exercise(app, root, port, scratch)
