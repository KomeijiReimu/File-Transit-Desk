import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const host = '127.0.0.1'
export const scratch = fileURLToPath(new URL('../../.slim/temp', import.meta.url))
export const password = () => `Ab9!${randomBytes(18).toString('hex')}`

// Wait for the data lock to be released before removing the isolated profile.
// A successful UI quit must be observed independently of cleanup.
export async function closeDesktop(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
  const force = setTimeout(() => child.kill('SIGKILL'), 5_000)
  try {
    const exited = once(child, 'exit')
    child.kill()
    await exited
  } finally {
    clearTimeout(force)
  }
}

// Each scenario owns its data directory. An explicit restart reuses only that
// directory, never a control URL or a browser session from the first process.
export async function withDesktop(run) {
  const binary = resolve(process.env.DESKTOP_BIN || '../../backend/bin/desktop')
  const root = await mkdtemp(join(scratch, 'transit-e2e-'))
  const data = join(root, 'data')
  let child
  async function launch() {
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
    return control
  }
  async function waitForExit() {
    // The UI must have requested the exit. Never mask a stuck shutdown by
    // sending SIGTERM here; only failure cleanup may terminate the process.
    if (child.exitCode === null && child.signalCode === null) {
      await once(child, 'exit', { signal: AbortSignal.timeout(10_000) })
    }
    assert.equal(child.exitCode, 0)
  }
  async function restartAfterQuit() {
    await waitForExit()
    return launch()
  }
  try {
    await mkdir(data)
    return await run(await launch(), root, restartAfterQuit, waitForExit)
  } finally {
    await closeDesktop(child)
    await rm(root, { recursive: true, force: true })
  }
}

async function freePort() {
  const socket = createServer().listen(0, host)
  await once(socket, 'listening')
  const { port } = socket.address()
  socket.close()
  await once(socket, 'close')
  return port
}

// The UI must submit the manual binding itself. Reject unsafe saves (which can
// restart a running service) and verify the persisted endpoint before any start.
// This guard never rewrites a request or starts a listener on the UI's behalf.
export async function guardLoopback(page, control, previousPort, routeScope = page.context()) {
  const port = previousPort ?? await freePort()
  const api = `${control.origin}/control/api`
  const safe = settings => settings.autoHost === false && settings.host === host && settings.port === port
    && ['open', 'password', 'accounts'].includes(settings.access)
  await routeScope.route(url => url.origin === control.origin && /^\/control\/api\/(save|start)$/.test(url.pathname), async route => {
    const request = route.request()
    let allowed = false
    try {
      if (new URL(request.url()).pathname === '/control/api/save') {
        allowed = safe(request.postDataJSON())
      } else {
        const authorization = await request.headerValue('authorization')
        const current = await page.request.get(`${api}/state`, {
          headers: { Origin: control.origin, Authorization: authorization, 'Content-Type': 'application/json' },
          maxRedirects: 0, timeout: 5_000,
        })
        const state = current.ok() && await current.json()
        allowed = state && !state.running && !state.stopping && safe(state.settings)
      }
    } catch {
      // Do not expose the launch URL, headers or settings through route errors.
    }
    if (!allowed) return route.abort('blockedbyclient')
    await route.continue()
  })
  return { host, port, origin: `http://${host}:${port}` }
}
