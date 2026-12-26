import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const accessPassword = '1234'
export const replacementPassword = '5678'
const hidden = 'previous-delivery.txt'

// Check the visible hit target before using a real touch event. A fixed footer
// or a transparent overlay must not silently cover an otherwise visible action.
export async function tap(target) {
  await target.waitFor()
  await target.scrollIntoViewIfNeeded()
  assert(await target.evaluate(element => {
    const rect = element.getBoundingClientRect()
    const x = rect.left + rect.width / 2
    const y = rect.top + rect.height / 2
    return element.contains(document.elementFromPoint(x, y))
  }))
  await target.tap()
}

// Inspect the original viewport before tap() can scroll a clipped action into view.
export async function checkUploadViewport(page, ...targets) {
  assert.deepEqual(page.viewportSize(), { width: 320, height: 568 })
  assert(await page.evaluate(() => scrollX === 0 && scrollY === 0 && document.documentElement.scrollWidth <= innerWidth + 1))
  assert(await page.locator('.upload-queue').evaluate(queue =>
    [queue, ...queue.children].every(el => el.scrollWidth <= el.clientWidth + 1)))
  for (const target of targets) {
    assert(await target.evaluate(element => {
      const box = element.getBoundingClientRect()
      return box.top >= 0 && box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth
        && element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
    }))
  }
}

async function zoomAndContrast(page, shot) {
  const cdp = await page.context().newCDPSession(page)
  try {
    await page.emulateMedia({ forcedColors: 'active' })
    assert(await page.evaluate(() => matchMedia('(forced-colors: active)').matches))
    await shot(page, 'visitor-contrast')
    await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 2 })
    await page.waitForFunction(() => visualViewport.scale >= 1.99)
    // Pinch changes the visual viewport only. Reflow is checked separately at
    // actual portrait/landscape layout widths with enlarged text in mobile.mjs.
    await shot(page, 'visitor-contrast-pinch-200pct-partial-viewport', { fullPage: false })
  } finally {
    await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 })
    await cdp.detach()
    await page.emulateMedia({ forcedColors: 'none' })
  }
}

async function visitInbox(page, origin, access, enter) {
  const [visit, list] = await Promise.all([
    page.waitForResponse(`${origin}/api/auth/visit`),
    page.waitForResponse(`${origin}/api/files/list?*`),
    enter(),
  ])
  assert(visit.ok() && visit.request().method() === 'POST')
  const identity = await visit.json()
  assert(identity.authenticated && identity.authMethod === 'visitor' && identity.access === access)
  assert(list.ok())
  const listing = await list.json()
  assert(listing.canUpload && !listing.canDownload && listing.scannedEntries === 0)
  assert.deepEqual(listing.entries, [])
  assert(!JSON.stringify(listing).includes(hidden))
  await page.waitForURL(url => url.pathname === '/files')
  await page.getByRole('button', { name: '发送文件', exact: true }).waitFor()
  assert.equal(await page.getByText(hidden).count(), 0)
}

export async function openInbox(page, { origin, inbox }, shot) {
  const previous = 'Already in the drop box\n'
  await writeFile(join(inbox, hidden), previous, { flag: 'wx' })
  await visitInbox(page, origin, 'open', () => page.goto(origin))
  await shot(page, 'visitor-inbox')
  await zoomAndContrast(page, shot)
  const item = { name: 'visitor-upload.txt', mimeType: 'text/plain', buffer: Buffer.from('From the visitor page\n') }
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    tap(page.getByRole('button', { name: '发送文件', exact: true })),
  ])
  await chooser.setFiles(item)
  await page.waitForURL(url => url.pathname === '/upload')
  const viewport = page.viewportSize()
  await page.setViewportSize({ width: 320, height: 568 })
  const file = page.locator('.upload-queue').getByText(item.name, { exact: true })
  const start = page.getByRole('button', { name: '开始上传', exact: true })
  const home = page.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '首页', exact: true })
  const back = page.getByRole('link', { name: '返回首页', exact: true })
  await home.waitFor()
  await file.waitFor()
  await start.waitFor()
  assert.equal(await back.count(), 0)
  assert.equal(await page.locator('#upload-target-path').count(), 0)
  await shot(page, 'visitor-upload-ready', { fullPage: false })
  await checkUploadViewport(page, file, start)
  await tap(start)
  await page.locator('.upload-queue [data-status=success]').waitFor()
  await page.getByText('上传完成，共 1 个文件。', { exact: true }).waitFor()
  await page.locator('.upload-queue').getByText('已保存到 收件箱', { exact: true }).waitFor()
  await shot(page, 'visitor-upload-complete', { fullPage: false })
  await checkUploadViewport(page, file, back)
  assert.equal(await back.getAttribute('href'), '/files')
  assert(await page.locator('.upload-page [role=progressbar][aria-valuenow="100"]:visible').count() <= 1)
  await page.setViewportSize(viewport)
  assert.deepEqual(await readFile(join(inbox, item.name)), item.buffer)
  assert.equal(await readFile(join(inbox, hidden), 'utf8'), previous)
  // Keep this browser's cookie, but stop background requests during restart.
  await page.goto('about:blank')
  assert((await page.request.get(`${origin}/api/auth/me`)).ok())
  return item.name
}

async function passwordForm(page, origin) {
  const [response] = await Promise.all([page.waitForResponse(`${origin}/api/auth/options`), page.goto(origin)])
  assert(response.ok())
  const options = await response.json()
  assert(options.access === 'password' && options.accountLoginEnabled === false && options.registrationEnabled === false
    && !options.adminLoginEnabled && !options.totpEnabled)
  const password = page.getByLabel('访问密码', { exact: true })
  await password.waitFor()
  assert.equal(new URL(page.url()).pathname, '/login')
  assert.equal(await page.locator('form input:visible').count(), 1)
  assert.equal(await page.getByRole('tab').count(), 0)
  return { password, enter: page.getByRole('button', { name: '进入', exact: true }) }
}

export async function passwordInbox(page, origin, { shot, current = accessPassword, rejected = '4321' } = {}) {
  // Reuse the same context and origin across both policy changes. Pause the
  // app's background requests so it cannot replace a cookie before the check.
  const me = `${origin}/api/auth/me`
  assert.equal((await page.request.get(me)).status(), 401)
  const anonymous = await page.request.post(`${origin}/api/auth/visit`, {
    headers: { Origin: origin }, data: {}, maxRedirects: 0,
  })
  assert.equal(anonymous.status(), 401)
  const { password, enter } = await passwordForm(page, origin)
  if (shot) await shot(page, 'visitor-password')
  await password.fill(rejected)
  const [denied] = await Promise.all([page.waitForResponse(`${origin}/api/auth/visit`), tap(enter)])
  assert.equal(denied.status(), 401)
  await page.getByRole('alert').filter({ hasText: '访问密码不正确' }).waitFor()
  await password.fill(current)
  await visitInbox(page, origin, 'password', () => tap(enter))
  await page.goto('about:blank')
  assert((await page.request.get(me)).ok())
}

export async function downloadCopy(page, origin, item, id) {
  const { password, enter } = await passwordForm(page, origin)
  await password.fill(accessPassword)
  const [visit] = await Promise.all([page.waitForResponse(`${origin}/api/auth/visit`), tap(enter)])
  assert(visit.ok() && (await visit.json()).authMethod === 'visitor')
  await tap(page.getByRole('button', { name: `打开 ${item.name}`, exact: true }))
  const action = page.getByRole('table', { name: '文件列表', exact: true }).getByRole('button', { name: `下载 ${item.name}`, exact: true })
  await action.waitFor()
  assert.equal(await page.getByRole('button', { name: '发送文件', exact: true }).count(), 0)
  const [lease, download] = await Promise.all([
    page.waitForResponse(`${origin}/api/files/download-lease`), page.waitForEvent('download'), tap(action),
  ])
  assert(lease.ok() && lease.request().method() === 'POST' && lease.request().postDataJSON().dirId === id)
  assert(new URL(download.url()).origin === origin)
  assert.deepEqual(await readFile(await download.path()), item.buffer)
}
