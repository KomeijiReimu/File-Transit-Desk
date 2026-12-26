// On a hosted Linux desktop, follow the app's actual xdg-open dispatch into a
// headed browser. No -no-open, URL extraction, page.goto or test-only Go code.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'
import { button, configure, dialog, startSharing, stopSharing } from './control.mjs'
import { closeDesktop, guardLoopback, scratch } from './desktop.mjs'

const { RUNNER_ENVIRONMENT, GITHUB_ACTIONS, DESKTOP_BIN, DISPLAY } = process.env
assert(GITHUB_ACTIONS === 'true' && RUNNER_ENVIRONMENT === 'github-hosted' && DISPLAY && DESKTOP_BIN)
const root = await mkdtemp(join(scratch, 'linux-window-'))
const profile = join(root, 'chrome')
const data = join(root, 'data')
const browser = join(root, 'browser')
let stage = 'setup', context, desktop, sender
try {
  await mkdir(data)
  // Select the generic xdg-open BROWSER route for this app only. Restore the
  // display in the launcher and forward the single argument to our own profile.
  await writeFile(browser, `#!/bin/sh
set -eu
test "$#" = 1
export DISPLAY="$FTD_DISPLAY"
exec google-chrome --user-data-dir="$FTD_PROFILE" --new-tab "$1"
`, { mode: 0o700 })
  const env = { PATH: '/usr/bin:/bin', HOME: process.env.HOME, XAUTHORITY: process.env.XAUTHORITY,
    BROWSER: browser, FTD_DISPLAY: DISPLAY, FTD_PROFILE: profile, TMPDIR: process.env.TMPDIR }
  context = await chromium.launchPersistentContext(profile, {
    channel: 'chrome', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 800 },
  })
  context.setDefaultTimeout(15_000)
  const anchor = await context.newPage() // closing the control tab must not quit Chrome
  const errors = []
  context.on('weberror', () => errors.push(stage))
  async function launch(reopen) {
    const loaded = context.waitForEvent('response', response => {
      const url = new URL(response.url())
      return url.hostname === '127.0.0.1' && url.pathname === '/control/api/state'
    })
    const child = spawn(resolve(DESKTOP_BIN), ['-data', data], { cwd: root, stdio: 'ignore', env })
    if (reopen) sender = child
    else desktop = child
    const [response, [code]] = await Promise.all([loaded,
      reopen ? once(child, 'exit', { signal: AbortSignal.timeout(10_000) }) : once(child, 'spawn')])
    if (reopen) assert.equal(code, 0)
    const page = response.frame().page()
    assert(response.ok() && page !== anchor && desktop.exitCode === null)
    const state = await response.json()
    assert(Boolean(state.running) === reopen && !state.stopping && state.settings.access === 'open')
    await button(page, reopen ? '停止共享' : '开启共享').waitFor()
    const url = new URL(page.url())
    assert(url.href === `${new URL(response.url()).origin}/control`)
    return { page, state, api: `${url.origin}/control/api` }
  }
  stage = 'initial-open'
  const first = await launch(false)
  const original = first.page.url()
  stage = 'start-loopback'
  const endpoint = await guardLoopback(first.page, new URL(original))
  async function checkReady() {
    const res = await fetch(`${endpoint.origin}/api/health/ready`, { redirect: 'error', signal: AbortSignal.timeout(3000) })
    assert(res.status === 200 && (await res.json()).ready === true)
  }
  const desk = { ...first, ...endpoint, issued: 0 }
  context.on('request', request => { if (request.url() === `${desk.api}/link`) desk.issued++ })
  await configure(desk, 'open')
  await startSharing(desk)
  await checkReady()
  await first.page.close()
  await checkReady()
  stage = 'reopen'
  const next = await launch(true)
  const { page, state } = next
  assert(page.url() === original && !anchor.isClosed() && page !== first.page)
  assert(state.settings.host === endpoint.host && state.settings.port === endpoint.port && state.settings.autoHost === false)
  assert(state.inbox && state.inbox === first.state.inbox && state.managementId && state.managementId === desk.state.managementId)
  await checkReady()
  assert(new URL((await page.getByTestId('host-address').innerText()).trim()).origin === endpoint.origin)
  stage = 'stop-loopback'
  await stopSharing({ ...desk, ...next })
  assert.equal(desk.issued, 0)
  stage = 'render'
  const card = page.locator('.hd-access')
  assert.equal(await card.locator('a, input, .hd-copy, .hd-code, .hd-address-select').count(), 0)
  await card.screenshot({ path: 'artifacts/linux-reopened.png', animations: 'disabled' })
  stage = 'quit'
  await button(page, '退出程序').click()
  const [[exit], reply] = await Promise.all([
    once(desktop, 'exit', { signal: AbortSignal.timeout(10_000) }),
    page.waitForResponse(`${desk.api}/quit`),
    button(dialog(page, '退出文件传输台？'), '确认退出').click(),
  ])
  assert(exit === 0 && reply.ok() && (await reply.json()).ok === true)
  assert.equal(errors.length, 0)
  console.log('Linux xdg-open: started loopback, closed tab, reopened same listener, stopped, UI quit, clean exit')
} catch (error) {
  // Neither exception bodies nor browser URLs belong in Actions logs.
  console.error(`Linux desktop failed: ${stage}; timeout=${['TimeoutError', 'AbortError'].includes(error.name)}`)
  process.exitCode = 1
} finally {
  const cleanup = await Promise.allSettled([closeDesktop(sender), closeDesktop(desktop), context?.close()])
  if (cleanup.some(result => result.status === 'rejected')) {
    console.error('Linux desktop process cleanup failed')
    process.exitCode = 1
  }
  await rm(root, { recursive: true, force: true, maxRetries: 3 })
}
