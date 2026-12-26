import assert from 'node:assert/strict'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { button, configure, dialog, pauseVisitorResource, setResource, startSharing, stopSharing } from './control.mjs'
import { checkUploadViewport, tap } from './visitor.mjs'

// Leave the real upload page with an unsent file. Revoking its destination
// restarts the service. Back must not carry the old queue into the new visit.
export async function staleDelivery(page, desk, root, shot, record) {
  await configure(desk, 'open')
  const path = join(root, 'team-drop')
  await mkdir(path)
  const target = await setResource(desk, { path, name: '小组收件箱' })
  const inbox = desk.state.settings.resources.find(item => item.path === desk.inbox)
  assert(inbox && inbox.id !== target.id)
  await startSharing(desk)
  const progress = record.deliveryProgress = { queued: false, rejoined: false, leases: 0, bodies: 0 }
  const visits = `${desk.origin}/api/auth/visit`
  const lease = `${desk.origin}/api/files/upload-lease`
  const raw = `${desk.origin}/api/files/upload-raw-by-lease`
  page.on('request', request => {
    if (request.url() === lease) progress.leases++
    if (request.url() === raw) progress.bodies++
  })
  await page.setViewportSize({ width: 320, height: 568 })
  const [visit] = await Promise.all([page.waitForResponse(visits), page.goto(desk.origin)])
  const initial = (await visit.json()).sessionBinding
  assert(visit.ok() && initial)
  const original = await page.evaluateHandle(() => document)
  const select = page.getByRole('combobox', { name: '收件位置' })
  await select.selectOption({ label: target.name })
  assert.equal(await select.inputValue(), target.id)
  const choose = async (buttonName, name) => {
    const [picker] = await Promise.all([page.waitForEvent('filechooser'), tap(button(page, buttonName))])
    await picker.setFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(name) })
    await page.locator('.upload-queue [data-status=queued]').getByText(name, { exact: true }).waitFor()
  }
  await choose('发送文件', '仅供小组.txt')
  const previous = page.url()
  assert.equal(new URL(previous).searchParams.get('dir'), target.id)
  progress.queued = true
  await tap(page.locator('.workspace-bottom').getByRole('link', { name: '首页', exact: true }))
  await select.waitFor()
  const [joined] = await Promise.all([page.waitForResponse(visits), pauseVisitorResource(desk, target)])
  const next = (await joined.json()).sessionBinding
  assert(joined.ok() && next && next !== initial)
  await select.waitFor({ state: 'detached' })
  await button(page, '发送文件').waitFor()
  progress.rejoined = true
  await page.goBack()
  await page.waitForURL(previous)
  const destination = page.getByRole('combobox', { name: '选择保存位置' })
  await destination.waitFor()
  await page.getByRole('alert').filter({ hasText: '文件不会自动发到别处。请重新选择位置和文件。' }).waitFor()
  assert(await original.evaluate(doc => doc === document))
  assert.equal(await page.locator('.upload-queue [data-status], input[type=file]:enabled').count(), 0)
  assert(!(await destination.innerText()).includes(inbox.name))
  assert(progress.leases === 0 && progress.bodies === 0)
  await shot(page, 'visitor-removed-destination', { fullPage: false })
  await tap(destination)
  await tap(page.getByRole('option', { name: inbox.name, exact: true }))
  const fresh = '新选文件.txt'
  await choose('选择文件', fresh)
  const [ticket] = await Promise.all([page.waitForRequest(lease), tap(button(page, '开始上传'))])
  const requested = ticket.postDataJSON()
  assert(requested.dirId === inbox.id && !requested.path && requested.fileName === fresh && requested.resourceVersion)
  assert.equal(await ticket.headerValue('x-session-binding'), next)
  await page.locator('.upload-queue [data-status=success]').filter({ hasText: fresh }).waitFor()
  assert(progress.leases === 1 && progress.bodies === 1)
  assert.deepEqual(await readdir(path), [])
  assert.deepEqual(await readdir(desk.inbox), [fresh])
  assert.deepEqual(await readFile(join(desk.inbox, fresh)), Buffer.from(fresh))
  await page.goto('about:blank')
  await stopSharing(desk)
  return { oldFileSent: false, explicitSelection: true, freshFileMatched: true }
}

// One second of silent mono PCM. Exercise real range playback without external
// audio, media emulation or playing any files belonging to the desktop user.
function silentWav() {
  const bytes = Buffer.alloc(44 + 16000)
  bytes.write('RIFF')
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(8000, 24)
  bytes.writeUInt32LE(16000, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36)
  bytes.writeUInt32LE(bytes.length - 44, 40)
  return bytes
}

async function longPressFile(page, shot) {
  const file = button(page, '预览 example.txt')
  await file.scrollIntoViewIfNeeded()
  const point = await file.evaluate(el => {
    const rect = el.getBoundingClientRect()
    const x = rect.left + rect.width / 2
    const y = rect.top + rect.height / 2
    return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null
  })
  assert(point)
  // Both preview and download first request a lease, even if a dialog flashes
  // and disappears before we inspect the DOM. Count events, never collect URLs.
  let leases = 0, downloads = 0
  const requested = req => { if (new URL(req.url()).pathname === '/api/files/download-lease') leases++ }
  const downloaded = () => { downloads++ }
  const cdp = await page.context().newCDPSession(page)
  page.on('request', requested)
  page.on('download', downloaded)
  try {
    const selected = page.getByRole('checkbox', { name: '选择 example.txt', exact: true })
    assert.equal(await selected.count(), 0)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
    try {
      // Selection must happen while held, not as a side effect of releasing.
      await selected.waitFor()
      assert(await selected.isChecked())
    } finally {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    }
    await page.getByText('已选 1 个文件', { exact: true }).waitFor()
    assert.equal(await button(page, 'example.txt').getAttribute('aria-pressed'), 'true')
    assert(await button(page, '下载所选').isEnabled())
    await shot(page, 'mobile-long-press')
    assert.equal(await page.getByRole('dialog').count(), 0)
    await tap(button(page, '取消'))
    await file.waitFor()
    assert.equal(await selected.count(), 0)
    assert.equal(leases, 0)
    assert.equal(downloads, 0)
  } finally {
    page.off('request', requested)
    page.off('download', downloaded)
    await cdp.detach()
  }
}

async function checkLargeText(page, shot) {
  const filename = page.getByText('example.txt', { exact: true })
  const upload = page.getByRole('link', { name: '上传', exact: true })
  const labels = [filename, upload, button(page, '选择')]
  for (const size of [{ width: 430, height: 932 }, { width: 844, height: 390 }]) {
    await page.setViewportSize(size)
    await page.evaluate(() => scrollTo(0, 0))
    const font = () => filename.evaluate(el => parseFloat(getComputedStyle(el).fontSize))
    const original = await font()
    const enlarged = await page.addStyleTag({ content: 'html { font-size: 150% !important }' })
    try {
      await page.evaluate(() => document.fonts.ready)
      assert(await font() > original)
      await shot(page, 'mobile-readonly-text-150pct', { fullPage: false })
      // Vertical scrolling is expected in landscape; horizontal clipping or a
      // covering overlay on a short label is not. Check actual text boxes too.
      for (const label of labels) {
        await label.scrollIntoViewIfNeeded()
        assert(await label.evaluate(el => {
          const box = el.getBoundingClientRect()
          const range = document.createRange()
          range.selectNodeContents(el)
          const text = range.getBoundingClientRect()
          return box.left >= -1 && box.right <= innerWidth + 1 && text.width > 0 && text.height > 0
            && text.left >= box.left - 1 && text.right <= box.right + 1
            && text.top >= box.top - 1 && text.bottom <= box.bottom + 1
            && el.contains(document.elementFromPoint(text.left + text.width / 2, text.top + text.height / 2))
        }))
      }
    } finally {
      await enlarged.evaluate(el => el.remove())
    }
  }
}

export async function mobileWorkspace(page, desk, root, shot) {
  const library = join(root, 'media-readonly')
  const drop = join(root, 'mobile-inbox')
  await mkdir(library)
  await mkdir(drop)
  const message = 'Read-only mobile preview <tag> & 共享'
  await writeFile(join(library, 'example.txt'), message)
  await writeFile(join(library, 'silence.wav'), silentWav())
  await writeFile(join(library, 'pixel.png'), Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'))
  await writeFile(join(drop, 'hidden.txt'), 'Not listed')
  await configure(desk, 'open')
  await setResource(desk, { path: library, name: 'media-readonly', download: true, upload: false })
  const target = await setResource(desk, { path: drop, name: 'mobile-inbox' })
  await startSharing(desk)

  await page.setViewportSize({ width: 320, height: 568 })
  await page.goto(desk.origin)
  const send = button(page, '发送文件')
  const libraryButton = button(page, '打开 media-readonly')
  await libraryButton.waitFor()
  assert.equal(await button(page, '打开 mobile-inbox').count(), 0)
  assert.equal(await page.getByText('hidden.txt').count(), 0)
  await tap(libraryButton)
  await longPressFile(page, shot)
  const sheet = dialog(page, '文件预览')
  for (const name of ['example.txt', 'pixel.png', 'silence.wav']) {
    await tap(button(page, `预览 ${name}`))
    await sheet.waitFor()
    if (name === 'example.txt') {
      const body = sheet.locator('pre')
      await body.waitFor()
      assert.equal(await body.textContent(), message)
      await shot(page, 'mobile-preview', { fullPage: false })
    } else if (name === 'pixel.png') {
      const image = sheet.locator('img')
      await image.evaluate(el => el.decode())
      assert(await image.evaluate(el => el.naturalWidth === 1 && el.naturalHeight === 1))
    } else {
      const audio = sheet.locator('audio')
      await audio.waitFor()
      assert(await audio.evaluate(el => el.controls && !el.autoplay && el.paused))
      await audio.evaluate(el => { void el.play().catch(() => {}) })
      await page.waitForFunction(() => document.querySelector('dialog[open] audio')?.currentTime > 0)
    }
    await tap(button(sheet, '关闭'))
    await sheet.waitFor({ state: 'hidden' })
    assert.equal(await send.count(), 0)
  }
  await shot(page, 'mobile-readonly')
  await checkLargeText(page, shot)
  await page.setViewportSize({ width: 320, height: 568 })
  await tap(button(page, '返回上级'))
  const recipients = page.getByRole('combobox', { name: '收件位置', exact: true })
  await recipients.selectOption({ label: 'mobile-inbox' })
  assert.equal(await recipients.inputValue(), target.id)
  assert.equal(await page.getByText('hidden.txt').count(), 0)
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), tap(send)])
  const items = [
    '跨设备传输与收件位置核对-超长文件名自动换行-東京-Δοκιμή-café-📎-2026.txt',
    'photo-album-2026-12-25-family-holiday-trip-to-the-mountains-original.txt',
    '收件清单-第三个文件-在窄屏上滚动到队尾后移除这条记录-20261225.txt',
  ]
    .map(name => ({ name, mimeType: 'text/plain', buffer: Buffer.from(name) }))
  await chooser.setFiles(items)
  await page.waitForURL(url => url.pathname === '/upload' && (url.searchParams.get('dir') || url.searchParams.get('dirId')) === target.id)
  const start = button(page, '开始上传')
  const rows = page.locator('.upload-queue [data-status]')
  const record = item => rows.filter({ has: page.getByText(item.name, { exact: true }) })
  async function checkQueue(status) {
    assert.equal(await rows.count(), items.length)
    for (const item of items) {
      const row = record(item)
      assert.equal(await row.getAttribute('data-status'), status)
      await row.getByText(`${status === 'success' ? '已保存到' : '保存到'} ${target.name}`, { exact: true }).waitFor()
    }
  }
  await start.waitFor()
  await checkQueue('queued')
  await shot(page, 'mobile-upload-batch-ready', { fullPage: false })
  await checkUploadViewport(page, start)
  await tap(start)
  await page.getByText('上传完成，共 3 个文件。', { exact: true }).waitFor()
  await shot(page, 'mobile-upload-batch-complete', { fullPage: false })
  await checkUploadViewport(page)
  await checkQueue('success')
  // Reach the last action while every long name is still in the queue.
  await button(record(items.at(-1)), '移除记录').scrollIntoViewIfNeeded()
  await shot(page, 'mobile-upload-batch-end', { fullPage: false })
  // Removing a receipt is a local action, not deletion of the delivered file.
  for (const [index, item] of [...items].reverse().entries()) {
    assert.deepEqual(await readFile(join(drop, item.name)), item.buffer)
    const row = record(item)
    await tap(button(row, '移除记录'))
    await row.waitFor({ state: 'detached' })
    assert.equal(await rows.count(), items.length - index - 1)
  }
  for (const item of items) assert.deepEqual(await readFile(join(drop, item.name)), item.buffer)
  assert.equal(await readFile(join(drop, 'hidden.txt'), 'utf8'), 'Not listed')
  assert.deepEqual(await readdir(desk.inbox), [])
  assert.deepEqual((await readdir(library)).sort(), ['example.txt', 'pixel.png', 'silence.wav'])
  await page.goto('about:blank')
  await pauseVisitorResource(desk, target)
  await stopSharing(desk)
}
