"""Exercise an in-place server upgrade and an offline, matched-binary rollback on Linux."""

from contextlib import contextmanager
import json
import os
from pathlib import Path
import runpy
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request


SCRIPTS = Path(__file__).resolve().parent
desktop = runpy.run_path(str(SCRIPTS / 'smoke-desktop.py'))
Client, free_port = desktop['Client'], desktop['free_port']
FILE = {'dirId': 'docs', 'path': 'upgrade.bin'}


class NoRedirects(urllib.request.HTTPRedirectHandler):
    handler_order = 100

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise SystemExit('Unexpected redirect from loopback server')


def client(origin):
    api = Client(origin)
    api.http.add_handler(NoRedirects())
    return api


def configure(root, port, admin):
    (root / 'files').mkdir(parents=True)
    (root / 'data').mkdir()
    digest = subprocess.run(
        [sys.executable, '-B', str(SCRIPTS / 'hash-admin-password.py'), '--format', 'phc'],
        input=admin['password'], text=True, capture_output=True, check=True, timeout=180,
        cwd=root, env=dict(os.environ, TMPDIR=str(root.parent), GOTMPDIR=str(root.parent)),
    ).stdout.strip()
    # JSON is also YAML; keep both documents independent of checkout/user settings.
    bootstrap = {'admin': {'username': admin['username'], 'password_hash': digest}}
    settings = {
        'server': {'host': '127.0.0.1', 'port': port},
        'accounts': {'totp_enabled': False, 'registration_enabled': False},
        'database': {'path': './data/filetrans.db'},
        'storage': {'dirs': [{'id': FILE['dirId'], 'name': 'Documents', 'type': 'directory',
                              'path': './files', 'allow_download': True, 'allow_upload': True}]},
    }
    (root / 'config.yaml').write_text(json.dumps(bootstrap), encoding='utf-8')
    (root / 'settings.yaml').write_text(json.dumps(settings), encoding='utf-8')


@contextmanager
def server(root, origin, admin):
    with subprocess.Popen([root / 'server', '-config', root / 'config.yaml'], cwd=root,
                          env={'TMPDIR': str(root.parent)}, stdin=subprocess.DEVNULL,
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as proc:
        try:
            api = client(origin)
            deadline = time.monotonic() + 30
            while proc.poll() is None and time.monotonic() < deadline:
                try:
                    ready = api.call('/api/health/ready')
                    if ready['ok'] and ready['ready']:
                        break
                except (urllib.error.URLError, ConnectionError, RuntimeError):
                    pass  # Connection refused or readiness still returning 503.
                time.sleep(0.1)
            else:
                raise SystemExit('Server did not become ready')
            login = api.call('/api/auth/admin-login', admin)
            if login['role'] != 'admin' or login['name'] != admin['username'] or not login['sessionBinding']:
                raise SystemExit('Administrator login failed')
            api.headers['X-Session-Binding'] = login['sessionBinding']
            yield api
            if proc.poll() is not None:
                raise SystemExit('Server exited before SIGTERM')
            proc.send_signal(signal.SIGTERM)
            if proc.wait(timeout=30) != 0:
                raise SystemExit('Server did not shut down cleanly')
        finally:
            if proc.poll() is None:
                proc.kill()


def seed(api, user, payload):
    account = api.call('/api/admin/users', user, expected=201)
    lease = api.call('/api/files/upload-lease', {'dirId': FILE['dirId'], 'path': '',
                     'fileName': FILE['path'], 'fileSize': len(payload)})
    api.call('/api/files/upload-raw-by-lease', payload, {'Authorization': 'Bearer ' + lease['lease'],
             'Content-Type': 'application/octet-stream'})
    share = {**FILE, 'type': 'download', 'maxUses': 2}
    active = api.call('/api/tokens', share)
    revoked = api.call('/api/tokens', share)
    api.call(f"/api/tokens/{revoked['id']}/revoke", {})
    return account['id'], active, revoked


def check_download(api, lease, prefix, payload):
    url = lease['url']
    if not url.startswith(prefix + '/download-by-lease?lease='):
        raise SystemExit('Expected a relative download lease URL')
    if api.call(url, binary=True) != payload:
        raise SystemExit('Downloaded contents changed')


def verify(admin, user, payload, records, prior_uses, exhaust=False):
    user_id, active, revoked = records
    member = client(admin.origin)
    login = member.call('/api/auth/account-login', user)
    if login['role'] != 'user' or login['userId'] != user_id or login['username'] != user['username']:
        raise SystemExit('Existing account identity changed')
    member.headers['X-Session-Binding'] = login['sessionBinding']
    download = member.call('/api/files/download-lease', FILE)
    check_download(member, download, '/api/files', payload)

    tokens = {item['id']: item for item in admin.call('/api/tokens')}
    if not tokens[revoked['id']]['revoked'] or tokens[active['id']]['uses'] != prior_uses:
        raise SystemExit('Share revocation or use count changed')
    public = client(admin.origin)  # Never send a login cookie to prove public authorization.
    public.call(f"/t/{revoked['token']}/download-lease", {}, expected=403)
    active_path = f"/t/{active['token']}/download-lease"
    check_download(public, public.call(active_path, {}), '/t', payload)
    if exhaust:
        public.call(active_path, {}, expected=403)


def smoke(work, old, new):
    root, backup = work / 'live', work / 'backup'
    admin = {'username': 'admin-' + secrets.token_hex(8), 'password': secrets.token_urlsafe(32)}
    user = {'username': 'user-' + secrets.token_hex(8), 'password': secrets.token_urlsafe(32)}
    payload = secrets.token_bytes(4096)
    port = free_port()
    origin = f'http://127.0.0.1:{port}'
    print('Baseline: create accounts, file and shares', flush=True)
    configure(root, port, admin)
    shutil.copy2(old, root / 'server')
    with server(root, origin, admin) as api:
        records = seed(api, user, payload)
        verify(api, user, payload, records, prior_uses=0)

    # Snapshot only after successful SIGTERM, including SQLite sidecars and the old executable.
    shutil.copytree(root, backup)
    print('Upgrade: verify existing data and consume the last share use', flush=True)
    shutil.copy2(new, root / 'server')
    with server(root, origin, admin) as api:
        verify(api, user, payload, records, prior_uses=1, exhaust=True)

    # Restore the whole tree at its original canonical path, never overlay a migrated DB.
    print('Rollback: restore matching program and snapshot, verify remaining use', flush=True)
    root.rename(work / 'upgraded')
    backup.rename(root)
    with server(root, origin, admin) as api:
        verify(api, user, payload, records, prior_uses=1)


if __name__ == '__main__':
    if len(sys.argv) != 3 or not os.path.isabs(os.environ.get('RUNNER_TEMP', '')):
        raise SystemExit('Set an absolute RUNNER_TEMP and run smoke-upgrade.py OLD_EXE NEW_EXE')
    os.umask(0o077)
    try:
        old, new = (Path(arg).resolve(strict=True) for arg in sys.argv[1:])
        if old.samefile(new):
            raise SystemExit('Expected separate baseline and candidate binaries')
        with tempfile.TemporaryDirectory(prefix='desk-upgrade-', dir=os.environ['RUNNER_TEMP']) as work:
            smoke(Path(work).resolve(), old, new)
    except Exception as error:
        # URLs, subprocess output and response bodies can all carry credentials.
        raise SystemExit(f'Upgrade smoke failed: {type(error).__name__}') from None
    print('Server upgrade and offline rollback passed.')
