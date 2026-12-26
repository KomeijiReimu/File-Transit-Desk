// On a hosted Linux desktop, follow the app's actual xdg-open dispatch into a
// headed browser. No -no-open, URL extraction, page.goto or test-only Go code.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, constants, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { button, configure, dialog, startSharing, stopSharing } from './control.mjs'
import { closeDesktop, guardLoopback } from './desktop.mjs'

const { RUNNER_ENVIRONMENT, GITHUB_ACTIONS, DESKTOP_BIN, DISPLAY, RUNNER_TEMP } = process.env
assert(GITHUB_ACTIONS === 'true' && RUNNER_ENVIRONMENT === 'github-hosted' && DISPLAY && DESKTOP_BIN && RUNNER_TEMP)
// Keep the profile and its Unix singleton socket off long checkout paths.
const root = await mkdtemp(join(RUNNER_TEMP, 'ftd-'))
const profile = join(root, 'chrome')
const data = join(root, 'data')
const browser = join(root, 'browser')
const trace = join(root, 'handoffs')
const events = { pages: 0, document: 0, exchange: 0, state: 0, ready: 0, openerError: false }
let stage = 'setup', context, desktop, sender, openedTab

// A Chrome handoff can create a tab without completing a navigation. Report
// only fixed categories and HTTP status codes, never a URL or page contents.
async function tabDiagnostics(page) {
  if (!page || page.isClosed()) return page ? 'closed' : 'missing'
  const url = new URL(page.url())
  if (url.href === 'about:blank') return 'blank'
  if (url.protocol === 'chrome-error:') return 'browser-error'
  if (url.hostname !== '127.0.0.1' || url.pathname !== '/control') return 'other'
  return Promise.race([
    page.evaluate(() => {
      const requests = performance.getEntriesByType('resource')
      const status = path => requests.find(r => r.name === location.origin + '/control/api/' + path)?.responseStatus ?? 0
      return {
        control: document.readyState, exchange: status('exchange'), state: status('state'),
        action: !!document.querySelector('.hd-main-action'),
      }
    }),
    delay(1500, 'control-unresponsive', { ref: false }),
  ])
}
try {
  stage = 'dependencies'
  for (const bin of ['/usr/bin/xdg-open', '/usr/bin/google-chrome']) await access(bin, constants.X_OK)
  await mkdir('artifacts', { recursive: true })
  await mkdir(data)
  // Select the generic xdg-open BROWSER route for this app only. Restore the
  // display in the launcher and forward the single argument to our own profile.
  await writeFile(browser, `#!/bin/sh
set -eu
echo enter >> "$FTD_TRACE"
test "$#" = 1
export DISPLAY="$FTD_DISPLAY"
rc=0
/usr/bin/google-chrome --user-data-dir="$FTD_PROFILE" --no-first-run --no-default-browser-check --new-tab "$1" || rc=$?
echo "exit=$rc" >> "$FTD_TRACE"
exit "$rc"
`, { mode: 0o700 })
  const env = { PATH: '/usr/bin:/bin', HOME: process.env.HOME, XAUTHORITY: process.env.XAUTHORITY,
    XDG_CURRENT_DESKTOP: 'X-Generic', FTD_TRACE: trace, LANG: 'C.UTF-8',
    BROWSER: browser, FTD_DISPLAY: DISPLAY, FTD_PROFILE: profile, TMPDIR: process.env.TMPDIR }
  stage = 'profile'
  context = await chromium.launchPersistentContext(profile, {
    channel: 'chrome', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 800 },
    // Chrome's ProcessSingletonNotificationCallback rejects ordinary second
    // launches if either instance has this switch (crbug.com/377940848).
    // Keep Playwright's pipe and the dedicated profile; only this test needs
    // the desktop's external URL dispatch to reach an existing browser.
    ignoreDefaultArgs: ['--enable-automation'],
  })
  console.log(`Linux xdg-open: Chrome ${context.browser()?.version() ?? 'unknown'}`)
  context.setDefaultTimeout(15_000)
  const anchor = await context.newPage() // closing the control tab must not quit Chrome
  const errors = []
  context.on('weberror', () => errors.push(stage))
  context.on('page', page => { openedTab = page; events.pages++ })
  context.on('requestfailed', request => {
    const url = new URL(request.url())
    if (url.hostname !== '127.0.0.1') return
    if (url.pathname === '/control') events.failed = 'document'
    if (url.pathname === '/control/api/exchange') events.failed = 'exchange'
    if (url.pathname === '/control/api/state') events.failed = 'state'
  })
  context.on('response', response => {
    const url = new URL(response.url())
    if (url.hostname !== '127.0.0.1') return
    if (url.pathname === '/control') events.document = response.status()
    if (url.pathname === '/control/api/exchange') events.exchange = response.status()
    if (url.pathname === '/control/api/state') events.state = response.status()
  })
  async function launch(reopen) {
    const phase = reopen ? 'reopen' : 'initial'
    stage = `${phase}-dispatch`
    openedTab = undefined
    events.failed = null
    events.document = events.exchange = events.state = 0
    const opened = context.waitForEvent('page')
    const exchanged = context.waitForEvent('response', response => {
      const url = new URL(response.url())
      return url.hostname === '127.0.0.1' && url.pathname === '/control/api/exchange'
    })
    const loaded = context.waitForEvent('response', response => {
      const url = new URL(response.url())
      return url.hostname === '127.0.0.1' && url.pathname === '/control/api/state'
    })
    const child = spawn(resolve(DESKTOP_BIN), ['-data', data], { cwd: root, stdio: ['ignore', 'ignore', 'pipe'], env })
    child.stderr.setEncoding('utf8').on('data', data => {
      if (/无法打开窗口|未能打开控制中心/.test(data)) events.openerError = true
    })
    if (reopen) sender = child
    else desktop = child
    const dispatched = reopen ? once(child, 'exit', { signal: AbortSignal.timeout(10_000) }) : once(child, 'spawn')
    const [response, page, exchange] = await Promise.all([loaded, opened, exchanged, dispatched.then(([code]) => {
      if (reopen) assert.equal(code, 0)
      stage = `${phase}-state`
    })])
    stage = `${phase}-profile`
    assert(response.ok() && response.frame().page() === page && page !== anchor && desktop.exitCode === null)
    assert(exchange.status() === 200 && exchange.request().method() === 'POST' && exchange.frame().page() === page)
    assert(new URL(exchange.url()).origin === new URL(response.url()).origin)
    const state = await response.json()
    assert(Boolean(state.running) === reopen && !state.stopping && state.settings.access === 'open')
    stage = `${phase}-button`
    await button(page, reopen ? '停止共享' : '开启共享').waitFor()
    const url = new URL(page.url())
    assert(url.href === `${new URL(response.url()).origin}/control`)
    assert.equal(events.exchange, 200)
    assert.equal(events.state, 200)
    // The new tab can finish loading before the forwarding process exits.
    // Observe its own receipt before dispatching another launch or quitting.
    stage = `${phase}-handoff`
    const expected = 'enter\nexit=0\n'.repeat(reopen ? 2 : 1)
    const signal = AbortSignal.timeout(5_000)
    for (;;) {
      const receipt = await readFile(trace, 'utf8')
      if (receipt === expected) break
      assert(expected.startsWith(receipt))
      await delay(50, undefined, { signal })
    }
    console.log(`Linux xdg-open: ${phase} new-tab exchange=200 state=200 button=visible launcher=0`)
    return { page, state, api: `${url.origin}/control/api` }
  }
  const first = await launch(false)
  const original = first.page.url()
  stage = 'start-loopback'
  // Keep save/start interception on the page making the writes. The second
  // externally opened tab must start like the first, without a context-wide
  // network interceptor left behind by the now closed control page.
  const endpoint = await guardLoopback(first.page, new URL(original), undefined, first.page)
  async function checkReady(point) {
    stage = `ready-${point}`
    const res = await fetch(`${endpoint.origin}/api/health/ready`, { redirect: 'error', signal: AbortSignal.timeout(3000) })
    assert(res.status === 200 && (await res.json()).ready === true)
    events.ready++
    console.log(`Linux xdg-open: ${point} ready=true`)
  }
  const desk = { ...first, ...endpoint, issued: 0 }
  context.on('request', request => { if (request.url() === `${desk.api}/link`) desk.issued++ })
  await configure(desk, 'open')
  await startSharing(desk)
  await checkReady('before-close')
  await first.page.close()
  await checkReady('tab-closed')
  const next = await launch(true)
  const { page, state } = next
  assert(page.url() === original && !anchor.isClosed() && page !== first.page)
  await guardLoopback(page, new URL(original), endpoint.port, page)
  assert(state.settings.host === endpoint.host && state.settings.port === endpoint.port && state.settings.autoHost === false)
  assert(state.inbox && state.inbox === first.state.inbox && state.managementId && state.managementId === desk.state.managementId)
  await checkReady('after-reopen')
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
  assert.equal(events.ready, 3)
  stage = 'handoffs'
  assert.equal(events.openerError, false)
  assert.equal(events.pages, 2)
  console.log('Linux xdg-open: two successful handoffs, same listener and management generation, stopped, UI quit, exit=0')
} catch (error) {
  // Neither exception bodies nor browser URLs belong in Actions logs.
  const marks = (await readFile(trace, 'utf8').catch(() => '')).split('\n').filter(line => /^(enter|exit=\d{1,3})$/.test(line))
  const tab = await tabDiagnostics(openedTab).catch(() => 'unavailable')
  console.error(`Linux desktop failed: ${stage}; timeout=${['TimeoutError', 'AbortError'].includes(error.name)}`,
    { ...events, tab, marks, desktopExit: desktop?.exitCode, senderExit: sender?.exitCode })
  process.exitCode = 1
} finally {
  const cleanup = await Promise.allSettled([closeDesktop(sender), closeDesktop(desktop), context?.close()])
  if (cleanup.some(result => result.status === 'rejected')) {
    console.error('Linux desktop process cleanup failed')
    process.exitCode = 1
  }
  await rm(root, { recursive: true, force: true, maxRetries: 3 })
}
