import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const accessPassword = '1234'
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
  await tap(page.getByRole('button', { name: '开始上传', exact: true }))
  await page.locator('.upload-queue [data-status=success]').waitFor()
  assert.deepEqual(await readFile(join(inbox, item.name)), item.buffer)
  assert.equal(await readFile(join(inbox, hidden), 'utf8'), previous)
  // Keep this browser's cookie, but stop background requests during restart.
  await page.goto('about:blank')
  assert((await page.request.get(`${origin}/api/auth/me`)).ok())
}

export async function passwordInbox(page, origin, shot) {
  // Reuse the *same* context and origin. A new profile would not prove the
  // former open session stopped working after the access policy changed.
  assert.equal((await page.request.get(`${origin}/api/auth/me`)).status(), 401)
  const anonymous = await page.request.post(`${origin}/api/auth/visit`, {
    headers: { Origin: origin }, data: {}, maxRedirects: 0,
  })
  assert.equal(anonymous.status(), 401)
  await page.goto(origin)
  const password = page.getByLabel('访问密码', { exact: true })
  await password.waitFor()
  assert.equal(new URL(page.url()).pathname, '/login')
  assert.equal(await page.locator('form input:visible').count(), 1)
  assert.equal(await page.getByRole('tab').count(), 0)
  await shot(page, 'visitor-password')
  const enter = page.getByRole('button', { name: '进入', exact: true })
  await password.fill('4321')
  const [denied] = await Promise.all([page.waitForResponse(`${origin}/api/auth/visit`), tap(enter)])
  assert.equal(denied.status(), 401)
  await page.getByRole('alert').filter({ hasText: '访问密码不正确' }).waitFor()
  await password.fill(accessPassword)
  await visitInbox(page, origin, 'password', () => tap(enter))
}
