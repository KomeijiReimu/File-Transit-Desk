"""Exercise an e22af7e503 desktop upgrade and offline rollback on a Linux Actions runner."""

from contextlib import contextmanager
import os
from pathlib import Path
import re
import runpy
import secrets
import select
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request


smoke = runpy.run_path(str(Path(__file__).with_name('smoke-desktop.py')))
Client, free_port = smoke['Client'], smoke['free_port']
DOC = {'dirId': 'docs', 'path': 'document.bin'}
RECEIVED = {'dirId': 'inbox', 'path': 'received.bin'}


def require(condition, message):
    if not condition:
        raise SystemExit(message)


class NoRedirects(urllib.request.HTTPRedirectHandler):
    handler_order = 100

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise SystemExit('Unexpected redirect from desktop')


def client(origin):
    require(re.fullmatch(r'http://127\.0\.0\.1:[0-9]+', origin), 'Expected loopback origin')
    api = Client(origin)  # No proxies; a separate cookie jar for every principal.
    api.http.add_handler(NoRedirects())
    return api


def state(desk):
    current = desk.call('/control/api/state')
    require(not current.get('error'), 'Desktop reported a profile or service error')
    return current


@contextmanager
def desktop(profile):
    root = profile.parent
    with subprocess.Popen([root / 'desktop', '-no-open', '-data', profile], cwd=root,
                          env={'HOME': str(root), 'TMPDIR': str(root.parent)},
                          stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
        try:
            # Validate before the very first HTTP request and never follow a redirect with a key.
            if proc.stdout is None or not select.select([proc.stdout], [], [], 20)[0]:
                raise SystemExit('Control did not start')
            launch = re.fullmatch(r'(http://127\.0\.0\.1:[0-9]+)/control#key=([\w-]+)',
                                  proc.stdout.readline(4096).decode('ascii').strip())
            if launch is None:
                raise SystemExit('Invalid control handoff')
            desk = client(launch[1])
            require(b'id="app"' in desk.call('/control', binary=True), 'Missing embedded control UI')
            session = desk.call('/control/api/exchange', {'key': launch[2]})['session']
            desk.headers['Authorization'] = 'Bearer ' + session
            initial = state(desk)
            require(not initial['running'] and not initial['stopping'] and not initial['addresses'],
                    'Desktop unexpectedly started sharing')
            yield desk
            desk.call('/control/api/quit', {})
            require(proc.wait(timeout=20) == 0, 'Desktop failed to shut down cleanly')
        finally:
            if proc.poll() is None:
                proc.kill()


@contextmanager
def sharing(desk):
    settings = state(desk)['settings']
    require(settings['host'] == '127.0.0.1' and not settings.get('autoHost'), 'Unsafe bind settings')
    origin = f"http://127.0.0.1:{settings['port']}"
    api = client(origin)
    desk.call('/control/api/start', {})
    current = state(desk)
    require(current['running'] and current['addresses'] == [origin], 'Unexpected service address')
    yield api
    desk.call('/control/api/stop', {})
    deadline = time.monotonic() + 20
    while state(desk)['stopping']:
        require(time.monotonic() < deadline, 'Service did not drain')
        time.sleep(0.05)
    require(not state(desk)['running'], 'Service did not stop')


def download(api, route, request, payload):
    url = api.call(route, request)['url']
    prefix = '/t' if route.startswith('/t/') else '/api/files'
    require(url.startswith(prefix + '/download-by-lease?lease='), 'Invalid download lease URL')
    require(api.call(url, binary=True) == payload, 'Downloaded bytes changed')


def legacy_quick(desk, file, payload, seed):
    item = dict(id='legacy', type='file', name=file.name, path=str(file),
                allowDownload=True, allowUpload=False)
    if seed:
        file.write_bytes(payload)
        desk.call('/control/api/save', {**state(desk)['settings'], 'host': '127.0.0.1',
                                       'port': free_port(), 'resources': [item]})
    settings = state(desk)['settings']
    require(settings['mode'] == 'quick' and settings['resources'] == [item], 'Legacy selection changed')
    with sharing(desk) as public:
        public.call('/api/dirs', expected=404)
        link = desk.call('/control/api/link', {'id': item['id'], 'kind': 'download', 'expected': item})
        require(link['path'].startswith('/share/'), 'Missing legacy download link')
        path = '/t/' + link['path'].split('/')[-1]
        download(public, path + '/download-lease', {}, payload)
        return path


def check_visitor(desk, profile, hidden, old_link):
    # Inspect the *unmodified* visitor selection before saving only network settings.
    quick = desk.call('/control/api/profile?mode=quick')
    inbox = profile / 'desk-inbox'
    require(quick['mode'] == 'quick' and quick['access'] == 'open' and quick['revision'],
            'Unexpected visitor profile')
    item, = quick['resources']
    require(item['id'] == 'inbox' and item['type'] == 'directory' and Path(item['path']) == inbox
            and item['allowUpload'] and not item['allowDownload'], 'Visitor inherited old resources')
    initial = state(desk)
    if initial['settings']['mode'] == 'quick':
        require(initial['settings'] == quick and Path(initial['inbox']) == inbox,
                'Initial visitor settings differ from the isolated profile')
    desk.call('/control/api/save', {**quick, 'host': '127.0.0.1', 'autoHost': False, 'port': free_port()})
    current = state(desk)
    require(Path(current['inbox']) == inbox and current['settings']['resources'] == [item],
            'Saving visitor settings changed the selection')
    with sharing(desk) as visitor:
        require(visitor.call('/api/auth/options')['access'] == 'open', 'Visitor policy changed')
        login = visitor.call('/api/auth/visit', {})
        visitor.headers['X-Session-Binding'] = login['sessionBinding']
        visible, = visitor.call('/api/dirs')
        require(visible['id'] == 'inbox' and not visible['allowDownload'] and visible['allowUpload'],
                'Visitor can access old resources')
        require(visitor.call('/api/files/list?dirId=inbox&path=')['entries'] == [], 'Inbox leaked files')
        visitor.call('/api/files/download-lease', hidden, expected=404)
        visitor.call('/api/files/download-lease', RECEIVED, expected=403)
        visitor.call(old_link + '/download-lease', {}, expected=404)
        require(desk.call('/control/api/inbox')['items'] == [], 'Old deliveries copied to visitor inbox')


class Accounts:
    def __init__(self, root):
        self.profile = root / 'accounts'
        self.inbox = self.profile / 'server-inbox'
        self.docs = root / 'files'
        self.admin = {'username': 'admin-' + secrets.token_hex(8), 'password': 'Adm1!' + secrets.token_hex()}
        self.guest = {'username': 'guest', 'password': 'G2!' + secrets.token_hex()}
        self.document = secrets.token_bytes(4096)
        self.received = secrets.token_bytes(1024)

    def configure(self, desk):
        self.docs.mkdir()
        (self.docs / DOC['path']).write_bytes(self.document)
        server = desk.call('/control/api/profile?mode=server')
        inbox, = server['resources']
        docs = dict(id='docs', name='Documents', type='directory', path=str(self.docs),
                    allowDownload=True, allowUpload=False)
        self.resources = [inbox, docs]
        desk.call('/control/api/save', {**server, **self.admin, 'guestPassword': self.guest['password'],
                                       'host': '127.0.0.1', 'port': free_port(), 'resources': self.resources})

    def verify(self, desk, phase):
        current = state(desk)
        settings = current['settings']
        require(settings['mode'] == 'server' and current['adminConfigured'] and current['guestEnabled']
                and settings['username'] == self.admin['username'], 'Existing account settings lost')
        require(Path(current['inbox']) == self.inbox and settings['resources'] == self.resources,
                'Account resource location or permission changed')
        if phase in ('upgrade', 'saved'):
            require(settings['access'] == 'accounts' and settings['remoteAdmin'] and not settings['autoHost'],
                    'Existing account access policy changed')
        if phase == 'saved':
            require(settings['uploadMaxFileMB'] == 8, 'New settings did not persist')

        with sharing(desk) as public:
            public.call('/api/dirs', expected=401)
            public.call('/api/files/download-lease', DOC, expected=401)
            admin, guest = client(public.origin), client(public.origin)
            login = admin.call('/api/auth/admin-login', self.admin)
            require(login['role'] == 'admin' and login['name'] == self.admin['username'], 'Admin login changed')
            admin.headers['X-Session-Binding'] = login['sessionBinding']
            login = guest.call('/api/auth/account-login', self.guest)
            require(login['role'] == 'user' and login['username'] == 'guest' and login['userId'],
                    'Guest login changed')
            guest.headers['X-Session-Binding'] = login['sessionBinding']
            if phase == 'baseline':
                self.guest_id = login['userId']
                share = admin.call('/api/tokens', {**DOC, 'type': 'download', 'maxUses': 4})
                self.link = '/t/' + share['token']
            require(login['userId'] == self.guest_id, 'Guest identity changed')
            guest.call('/api/files/upload-lease', {'dirId': 'docs', 'path': '', 'fileName': 'no.bin',
                                                   'fileSize': 1}, expected=403)
            download(guest, '/api/files/download-lease', DOC, self.document)
            if phase in ('baseline', 'upgrade'):
                name = RECEIVED['path'] if phase == 'baseline' else 'new.bin'
                lease = guest.call('/api/files/upload-lease', {'dirId': 'inbox', 'path': '', 'fileName': name,
                                   'fileSize': len(self.received), 'operationId': secrets.token_hex(16)})
                guest.call('/api/files/upload-raw-by-lease', self.received,
                           {'Authorization': 'Bearer ' + lease['lease'], 'Content-Type': 'application/octet-stream'})
                require((self.inbox / name).read_bytes() == self.received, 'Inbox upload failed')
            require((self.inbox / RECEIVED['path']).read_bytes() == self.received, 'Old delivery lost')
            guest.call('/api/files/download-lease', RECEIVED, expected=403)
            if phase in ('upgrade', 'saved'):
                names = {item['name'] for item in desk.call('/control/api/inbox')['items']}
                require(names == {RECEIVED['path'], 'new.bin'}, 'Deliveries missing from control inbox')
            if phase == 'rollback':
                require(not (self.inbox / 'new.bin').exists(), 'Rollback overlaid the upgraded profile')

            info = public.call(self.link + '/info')
            prior = {'baseline': 0, 'upgrade': 1, 'saved': 2, 'rollback': 1}[phase]
            require(info['valid'] and info['uses'] == prior and info['maxUses'] == 4, 'Share usage changed')
            download(public, self.link + '/download-lease', {}, self.document)


def upgrade(work, old, new):
    root, backup = work / 'live', work / 'backup'
    root.mkdir()
    quick = root / 'quick'
    file, payload = quick / 'inbox' / 'legacy.bin', secrets.token_bytes(2048)
    accounts = Accounts(root)
    print('Baseline: create two independent desktop profiles', flush=True)
    shutil.copy2(old, root / 'desktop')
    with desktop(quick) as desk:
        link = legacy_quick(desk, file, payload, seed=True)
    with desktop(accounts.profile) as desk:
        accounts.configure(desk)
        accounts.verify(desk, 'baseline')

    # Both processes exited cleanly. Include the matching binary, SQLite sidecars and external files.
    shutil.copytree(root, backup)
    shutil.copy2(new, root / 'desktop')
    print('Upgrade: check token-only isolation and original files', flush=True)
    with desktop(quick) as desk:
        require(state(desk)['settings']['mode'] == 'quick', 'Unexpected migrated profile')
        require(not desk.call('/control/api/profile?mode=server')['remoteAdmin'], 'New remote admin enabled')
        check_visitor(desk, quick, {'dirId': 'legacy', 'path': file.name}, link)
    require(file.read_bytes() == payload, 'Legacy file changed')

    print('Upgrade: check account service before and after a settings change', flush=True)
    with desktop(accounts.profile) as desk:
        accounts.verify(desk, 'upgrade')
        # Stop changes the revision. Use the freshly loaded profile, never the pre-start draft.
        settings = state(desk)['settings']
        require(settings['revision'], 'Missing settings revision')
        desk.call('/control/api/save', {**settings, 'uploadMaxMB': 16, 'uploadMaxFileMB': 8})
    with desktop(accounts.profile) as desk:
        accounts.verify(desk, 'saved')
        check_visitor(desk, accounts.profile, DOC, accounts.link)
    require((accounts.inbox / RECEIVED['path']).read_bytes() == accounts.received, 'Old delivery changed')

    print('Rollback: restore offline snapshot and reopen both profiles', flush=True)
    root.rename(work / 'upgraded')
    backup.rename(root)  # Restore at the original absolute paths, never over a migrated database.
    with desktop(quick) as desk:
        legacy_quick(desk, file, payload, seed=False)
    with desktop(accounts.profile) as desk:
        accounts.verify(desk, 'rollback')


if __name__ == '__main__':
    runner = os.environ.get('RUNNER_TEMP', '')
    require(sys.platform == 'linux' and os.environ.get('GITHUB_ACTIONS') == 'true' and os.path.isabs(runner),
            'Requires Linux GitHub Actions with an absolute RUNNER_TEMP')
    require(len(sys.argv) == 3, 'Usage: smoke-desktop-upgrade.py OLD_EXE NEW_EXE')
    os.umask(0o077)
    try:
        old, new = (Path(arg).resolve(strict=True) for arg in sys.argv[1:])
        require(not old.samefile(new), 'Expected separate baseline and candidate binaries')
        with tempfile.TemporaryDirectory(prefix='desktop-upgrade-', dir=runner) as work:
            upgrade(Path(work).resolve(), old, new)
    except Exception as error:
        # Do not print exception details: URLs, credentials and response bodies are private.
        raise SystemExit(f'Desktop upgrade failed: {type(error).__name__}') from None
    print('Desktop upgrade and offline rollback passed.')
