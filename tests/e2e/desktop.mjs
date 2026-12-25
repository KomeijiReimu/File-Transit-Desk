import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

const host = '127.0.0.1'
export const password = () => `Ab9!${randomBytes(18).toString('hex')}`

// The browser and the API each redeem their own single-use bootstrap key.
export async function withDesktop(run) {
  const binary = resolve(process.env.DESKTOP_BIN || '../../backend/bin/desktop')
  const root = await mkdtemp(join(tmpdir(), 'transit-e2e-'))
  const data = join(root, 'data')
  let child
  try {
    await mkdir(data)
    child = spawn(binary, ['-no-open', '-data', data], {
      cwd: root, stdio: ['ignore', 'pipe', 'ignore'],
    })
    await once(child, 'spawn')
    const lines = createInterface({ input: child.stdout })
    const [first] = await once(lines, 'line', { signal: AbortSignal.timeout(15_000) })
    lines.close()
    child.stdout.resume()
    const control = new URL(first)
    assert(control.protocol === 'http:' && control.hostname === host && control.pathname === '/control')
    assert(new URLSearchParams(control.hash.slice(1)).get('key'))
    return await run(control, root)
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const force = setTimeout(() => child.kill('SIGKILL'), 5_000)
      const exited = once(child, 'exit')
      child.kill()
      await exited
      clearTimeout(force)
    }
    await rm(root, { recursive: true, force: true })
  }
}

export async function freePort() {
  const socket = createServer().listen(0, host)
  await once(socket, 'listening')
  const { port } = socket.address()
  socket.close()
  await once(socket, 'close')
  return port
}

export async function startService(control, root) {
  const headers = { Origin: control.origin, 'Content-Type': 'application/json' }
  async function api(action, payload) {
    const response = await fetch(`${control.origin}/control/api/${action}`, {
      method: payload ? 'POST' : 'GET', headers, body: JSON.stringify(payload),
      redirect: 'error', signal: AbortSignal.timeout(20_000),
    })
    assert(response.ok, `${action}: HTTP ${response.status}`)
    if (action === 'exchange' || action === 'state') return response.json()
    await response.body?.cancel()
  }

  const key = new URLSearchParams(control.hash.slice(1)).get('key')
  const { session } = await api('exchange', { key })
  assert(session)
  headers.Authorization = `Bearer ${session}`
  const { settings } = await api('state')
  const shared = join(root, 'shared')
  const empty = join(shared, 'empty')
  await mkdir(empty, { recursive: true })
  const port = await freePort()
  const admin = password()
  const guest = password()
  await api('save', {
    ...settings, mode: 'server', host, port, username: 'admin', password: admin, guestPassword: guest,
    resources: [{ id: 'desk', name: '收件箱', path: shared, type: 'directory', allowDownload: true, allowUpload: true }],
  })
  await api('start', {})
  assert((await api('state')).running)
  return { origin: `http://${host}:${port}`, shared, empty, admin, guest }
}
