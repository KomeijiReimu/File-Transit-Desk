#!/usr/bin/env bash
# Run from the repo root after building backend/Dockerfile as file-trans-backend:ci.
set -euo pipefail
umask 077
export TMPDIR="${RUNNER_TEMP:-$PWD/.slim/temp}"
python3 -EB - <<'PY'
import json, os, re, runpy, secrets, subprocess, tempfile
from pathlib import Path

Client = runpy.run_path('scripts/smoke-desktop.py')['Client']
image = 'file-trans-backend:ci'
project = 'desk-' + secrets.token_hex(8)
compose = ['docker', 'compose', '--env-file', '/dev/null', '-p', project, '-f']
spec = json.loads(subprocess.check_output([*compose, 'backend/docker-compose.example.yml', 'config', '--format', 'json']))
with tempfile.TemporaryDirectory(prefix=project, dir=os.environ['TMPDIR']) as tmp:
    root = Path(tmp).resolve()
    # Compose normalized both build contexts to absolute paths. Replace every
    # bind source before starting anything; never mount the checkout's data.
    if set(spec['services']) != {'backend', 'frontend'}:
        raise SystemExit('Unexpected Compose services')
    backend, frontend = (spec['services'][key] for key in ('backend', 'frontend'))
    for service in (backend, frontend):
        service.pop('container_name', None)
        service['logging'] = {'driver': 'none'}
    backend['image'] = image
    frontend['ports'] = ['127.0.0.1::80']
    if frontend.get('volumes') or backend.get('ports'):
        raise SystemExit('Unexpected frontend mounts or backend ports')
    for mount in backend['volumes']:
        if mount['type'] != 'bind' or mount['target'] not in ('/app/config', '/app/data', '/app/uploads'):
            raise SystemExit('Unexpected backend mount')
        path = root / Path(mount['target']).name
        path.mkdir(mode=0o700)
        mount['source'] = str(path)
    compose.append(str(root / 'compose.json'))
    Path(compose[-1]).write_text(json.dumps(spec))
    subprocess.run([*compose, 'build', 'frontend'], check=True)

    username, password = 'admin' + secrets.token_hex(5), secrets.token_urlsafe(32)
    bootstrap = subprocess.check_output(['python3', 'scripts/hash-admin-password.py', '--format', 'bootstrap'],
                                        input=password + '\n', text=True)
    (root / 'config/config.yaml').write_text(bootstrap.replace('username: admin', 'username: ' + username))
    settings = Path('backend/settings.example.yaml').read_text()
    for old, new in [('totp_enabled: true', 'totp_enabled: false'), ('trust_proxy_headers: false', 'trust_proxy_headers: true'),
                     ('trusted_proxy_cidrs: []', 'trusted_proxy_cidrs: ["172.28.0.10/32"]'),
                     ('./data/filetrans.db', '/app/data/filetrans.db'), ('./uploads', '/app/uploads')]:
        assert old in settings
        settings = settings.replace(old, new)
    (root / 'config/settings.yaml').write_text(settings)

    def own(owner):
        subprocess.run(['docker', 'run', '--rm', '--pull', 'never', '--network', 'none', '--user', '0:0',
                        '-v', f'{root}:/scratch', image, 'chown', '-R', owner,
                        '/scratch/config', '/scratch/data', '/scratch/uploads'], check=True)

    try:
        own('filetrans:filetrans')
        subprocess.run([*compose, 'up', '--no-build', '--pull', 'never', '--wait', '--wait-timeout', '120'], check=True)
        endpoint = subprocess.check_output([*compose, 'port', 'frontend', '80'], text=True).strip()
        assert re.fullmatch(r'127\.0\.0\.1:\d+', endpoint)
        api = Client('http://' + endpoint)  # Origin, cookie jar and no HTTP proxy
        assert b'id="app"' in api.call('/', binary=True)
        login = api.call('/api/auth/admin-login', {'username': username, 'password': password})
        assert login['role'] == 'admin' and login['name'] == username
        api.headers['X-Session-Binding'] = login['sessionBinding']
        assert any(d['id'] == 'default' and d['root'] == '/app/uploads' for d in api.call('/api/dirs'))
        data = b'compose smoke'
        lease = api.call('/api/files/upload-lease', dict(dirId='default', path='', fileName='tiny.txt',
                         fileSize=len(data), operationId=secrets.token_hex(16)))
        api.call(lease['rawUploadUrl'], data, {'Content-Type': 'application/octet-stream', 'Authorization': 'Bearer ' + lease['lease']})
        receipt = api.call('/api/files/download-lease', dict(dirId='default', path='tiny.txt'))
        assert api.call(receipt['url'], binary=True) == data
        print('Compose nginx, administrator login, resources and file round trip passed.')
    finally:
        try:
            subprocess.run([*compose, 'down', '--timeout', '5', '--rmi', 'local'], check=True)
        finally:
            own(f'{os.getuid()}:{os.getgid()}')
PY
