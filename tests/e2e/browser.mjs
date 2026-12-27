import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { password, scratch, withDesktop } from './desktop.mjs'
import { adminUsername, button, checkUndoAddition, checkUploadOnlyHint, configure, confirmDelivery, confirmImportCopy, connectDesk, dialog, inboxLink, resource, savePrivateFile, saveTotp, setInboxAccess, setResource, startSharing, stopSharing } from './control.mjs'
import { accessPassword, downloadCopy, openInbox, passwordInbox, replacementPassword, tap } from './visitor.mjs'
import { mobileWorkspace, staleDelivery } from './mobile.mjs'
import { homeDownloads, previewLibrary, refreshFolder } from './previews.mjs'
import { stopStreamingUpload, stopUpload } from './stop-upload.mjs'
import { observeDirectory, observeUpload } from './timings.mjs'

const output = 'artifacts'
const report = []
const phone = { width: 390, height: 844 }
const desktop = { width: 1440, height: 900 }
const link = (page, name) => page.getByRole('link', { name, exact: true })
const text = (page, value) => page.getByText(value, { exact: true })
const file = (name, contents) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(contents) })
const batch = [file('note.txt', 'Hello, 文件传输台!\n'), file('empty.txt', '')]

// Playwright errors, traces and page URLs may contain passwords, keys or leases.
// Only allowlisted flags and source positions leave this function.
function failureInfo(error) {
  return {
    location: error.stack?.match(/(?:browser|desktop|visitor|control|mobile|previews|timings|stop-upload)\.mjs:\d+:\d+/g),
    timeout: error.name === 'TimeoutError',
    assertion: error.code === 'ERR_ASSERTION',
    detached: /element (?:is not attached to|(?:is|was) detached from) the DOM/i.test(error.message),
    strictMode: /strict mode violation:/i.test(error.message),
  }
}

async function step(name, run) {
  const record = { name, status: 'running', pageErrors: 0, httpErrors: [] }
  report.push(record)
  console.log(name)
  try {
    const result = await run()
    assert.equal(record.pageErrors, 0)
    record.status = 'passed'
    return result
  } catch (error) {
    record.status = 'failed'
    Object.assign(record, failureInfo(error))
    throw error
  } finally {
    await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2))
  }
}

async function newPage(browser, viewport = desktop, colorScheme = 'light') {
  // A fresh profile per role; public shares must work without an account cookie.
  const page = await browser.newPage({
    viewport, isMobile: viewport === phone, hasTouch: viewport === phone,
    locale: 'zh-CN', reducedMotion: 'reduce', colorScheme, serviceWorkers: 'block',
  })
  monitor(page)
  return page
}

function monitor(page) {
  page.setDefaultTimeout(12_000)
  page.on('pageerror', () => { report.at(-1).pageErrors++ })
  page.on('response', response => {
    if (response.status() >= 400) report.at(-1).httpErrors.push(response.status())
  })
}

// Check the actual PNG before it enters the upload directory. Dialogs sit
// above Playwright's mask overlay; counts alone cannot establish redaction.
const cardPath = '.resource-card .resource-head p'
const rootLabel = '.picker-toolbar [aria-label="选择服务端文件根目录"] .glass-select-text'
const pathChecks = {
  'web-account-selection': ['.path-picker-line input', cardPath],
  'picker-empty': ['#picker-address-input', rootLabel, '.picker-breadcrumbs', '.picker-current-location small:first-of-type', cardPath],
  'desk-account-selection': ['#hd-path'],
  'desk-original-audience': ['dialog .hd-path'],
  'desk-paused-audience': ['dialog .hd-path'],
}

// Measure the masked layout, not the page after screenshot styles have been
// removed. The five fixtures are desktop, full-page captures at 1 CSS px/px.
async function pathRegions(page, name, underPicker) {
  return page.evaluate(({ selectors, cardPath, picker, underPicker }) => {
    if (devicePixelRatio !== 1 || scrollX || scrollY) throw new Error('Unexpected path screenshot origin')
    const scrim = document.querySelector('.picker-backdrop')
    if (picker && (!scrim || getComputedStyle(scrim).opacity !== (underPicker ? '0' : '1'))) {
      throw new Error('Unexpected picker visibility')
    }
    return selectors.map(selector => {
      const fields = document.querySelectorAll(selector)
      const expected = selector === cardPath ? document.querySelectorAll('.resource-card').length : 1
      if (!expected || fields.length !== expected) throw new Error('Missing path field')
      return Array.from(fields, field => {
        if (selector === cardPath && (getComputedStyle(field).webkitTextFillColor !== 'rgba(0, 0, 0, 0)' ||
          getComputedStyle(field).textShadow !== 'none')) throw new Error('Card path not hidden at source')
        let { left, top, right, bottom } = field.getBoundingClientRect()
        for (let p = field.parentElement; p && p !== document.body; p = p.parentElement) {
          const style = getComputedStyle(p)
          const rect = p.getBoundingClientRect()
          if (style.overflowX !== 'visible') {
            left = Math.max(left, rect.left + p.clientLeft)
            right = Math.min(right, rect.left + p.clientLeft + p.clientWidth)
          }
          if (style.overflowY !== 'visible') {
            top = Math.max(top, rect.top + p.clientTop)
            bottom = Math.min(bottom, rect.top + p.clientTop + p.clientHeight)
          }
        }
        if (right <= left || bottom <= top) throw new Error('Empty path field')
        // Never paint over picker controls. The source text is also hidden
        // before compositing; every card gets a separate, unoccluded check.
        if (picker && !underPicker && selector === cardPath) {
          top = Math.max(top, scrim.getBoundingClientRect().bottom)
          if (top >= bottom) return null
        }
        // Check the actual CSS-masked card without painting or adding an
        // overlay on this pass. Fractional exterior pixels can blend edges.
        if (underPicker) {
          if (right - left < 4 || bottom - top < 4) throw new Error('Insufficient card coverage')
          return [Math.ceil(left), Math.ceil(top), Math.floor(right), Math.floor(bottom)]
        }
        return [Math.floor(left), Math.floor(top), Math.ceil(right), Math.ceil(bottom)]
      })
    })
  }, { selectors: underPicker ? [cardPath] : pathChecks[name], cardPath, picker: name === 'picker-empty', underPicker })
}

async function capturePaths(page, name, options, underPicker = false) {
  const key = underPicker ? 'picker-background' : name
  const { style, ...capture } = options
  const sheet = await page.addStyleTag({ content: style + (underPicker ? '\n.picker-backdrop { opacity: 0 !important; transition: none !important }' : '') })
  try {
    const regions = await pathRegions(page, name, underPicker)
    const raw = await page.screenshot(capture)
    assert.deepEqual(await pathRegions(page, name, underPicker), regions)
    const record = report.at(-1)
    record.pathRegions = { ...record.pathRegions, [key]: regions }
    // Source CSS alone cannot guarantee a flat colour: focus rings, adjacent
    // shadows and the fixed backdrop can change pixels inside the field.
    const encoded = underPicker ? raw.toString('base64') : await page.evaluate(async ({ raw, regions }) => {
      const image = await createImageBitmap(new Blob([Uint8Array.from(atob(raw), c => c.charCodeAt(0))], { type: 'image/png' }))
      const ctx = new OffscreenCanvas(image.width, image.height).getContext('2d')
      ctx.drawImage(image, 0, 0)
      image.close()
      ctx.fillStyle = '#737373'
      for (const [x, y, right, bottom] of regions.flat().filter(Boolean)) {
        if (x < 0 || y < 0 || right > ctx.canvas.width || bottom > ctx.canvas.height) throw new Error('Path outside screenshot')
        ctx.fillRect(x, y, right - x, bottom - y)
      }
      const blob = await ctx.canvas.convertToBlob({ type: 'image/png' })
      return new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result.split(',')[1])
        reader.onerror = () => reject(reader.error)
        reader.readAsDataURL(blob)
      })
    }, { raw: raw.toString('base64'), regions })
    // Decode exactly the bytes destined for disk, including all boundary pixels.
    const { counts, digests } = await page.evaluate(async ({ encoded, regions, underPicker }) => {
      const image = await createImageBitmap(new Blob([Uint8Array.from(atob(encoded), c => c.charCodeAt(0))], { type: 'image/png' }))
      const ctx = new OffscreenCanvas(image.width, image.height).getContext('2d', { willReadFrequently: true })
      ctx.drawImage(image, 0, 0)
      image.close()
      const hashes = []
      const counts = regions.map(group => {
        const visible = group.filter(Boolean)
        for (const [x, y, right, bottom] of visible) {
          const pixels = ctx.getImageData(x, y, right - x, bottom - y).data
          if (pixels.some((v, i) => v !== (i % 4 === 3 ? 255 : 115))) return 0
          // Pin each already-verified RGBA rectangle in pathRegions order so
          // an independent reviewer can compare it without the full raw PNG.
          if (underPicker) hashes.push(crypto.subtle.digest('SHA-256', pixels))
        }
        return visible.length || 'behind-scrim'
      })
      const digests = (await Promise.all(hashes)).map(buffer =>
        Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, '0')).join(''))
      return { counts, digests }
    }, { encoded, regions, underPicker })
    record.pathMasks = { ...record.pathMasks, [key]: counts }
    assert(counts.every((count, i) => count > 0 ||
      (!underPicker && name === 'picker-empty' && pathChecks[name][i] === cardPath && count === 'behind-scrim')))
    if (underPicker) {
      assert.equal(digests.length, regions.flat().length)
      record.pickerBackgroundRgbaSha256 = digests
    }
    return Buffer.from(encoded, 'base64')
  } finally {
    await sheet.evaluate(el => el.remove())
  }
}

async function shot(page, name, { fullPage = true } = {}) {
  await page.evaluate(() => document.fonts.ready)
  const { width, height } = page.viewportSize()
  const scheme = await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
  await page.locator(`html[data-theme=${scheme}]`).waitFor({ state: 'attached' })
  const demo = name === 'control-qr-fixture'
  // Capture full pages and fixed dialogs in a single coordinate system.
  if (pathChecks[name]) {
    assert(fullPage)
    await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: 'instant' }))
  }
  const mask = [page.locator('input[type=password], [autocomplete*=password], input[readonly], textarea[readonly], [autocomplete=one-time-code]:not(:placeholder-shown)')]
  if (!demo) mask.push(page.locator('img[alt*=二维码], .qr, [id*=qr i], [class*=qr i], canvas:not(.ft-optics canvas), .service-address-card'))
  const options = {
    fullPage, maskColor: '#737373',
    // Hide the text at its source, including cards behind the picker and
    // editable fields. Do not change values, wrapping or element geometry.
    style: `.host-desk .hd-path, .host-desk [aria-label="待分享文件"] p, dialog .hd-path,
      #hd-path, .hd-item-copy [title], .path-picker-line input, ${cardPath},
      #picker-address-input, .picker-breadcrumbs, .picker-current-location small:first-of-type,
      ${rootLabel}, .file-share-form select,
      dialog input[readonly] ${demo ? '' : ', [data-testid="host-address"], .hd-address-select select'} {
      color: transparent !important; -webkit-text-fill-color: transparent !important;
      text-shadow: none !important; background: #737373 !important; box-shadow: none !important;
      transition: none !important; border-radius: 0 !important; border-color: #737373 !important;
    }
    .picker-breadcrumbs button, ${rootLabel} > * {
      visibility: hidden !important;
    }
    ${cardPath} { position: relative !important; z-index: 1 !important; }
    .picker-breadcrumbs::-webkit-scrollbar, .picker-breadcrumbs::-webkit-scrollbar-thumb,
    .picker-breadcrumbs::-webkit-scrollbar-track, #hd-path::selection, #picker-address-input::selection {
      background: #737373 !important; color: transparent !important;
    }`,
    animations: demo ? 'allow' : 'disabled', caret: 'hide', mask,
  }
  const png = pathChecks[name] ? await capturePaths(page, name, options) : await page.screenshot(options)
  if (name === 'picker-empty') {
    // The saved image includes a translucent blur. Verify every source card
    // separately without compositing the fixed picker. Never save this pass.
    await capturePaths(page, name, options, true)
  }
  await writeFile(join(output, `${name}-${width}x${height}-${scheme}.png`), png)
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
}

async function startOpen(browser, control, root) {
  const page = await newPage(browser)
  const desk = await connectDesk(page, control, root)
  await shot(page, 'control')
  await page.setViewportSize({ width: 768, height: 1024 })
  await page.emulateMedia({ colorScheme: 'dark' })
  await shot(page, 'control')
  await page.setViewportSize({ width: 760, height: 540 })
  await shot(page, 'control')
  await page.setViewportSize({ width: 1080, height: 760 })
  await configure(desk, 'open')
  const state = await startSharing(desk)
  assert.equal(desk.issued, 0)
  assert.equal(state.settings.resources.length, 1)
  const [inbox] = state.settings.resources
  assert(inbox.path === desk.inbox && inbox.allowUpload && !inbox.allowDownload)
  await shot(page, 'quick-local')
  return desk
}

// Check actual hit areas, not the size of the artwork inside each control.
// Native labels activate the switches, radio buttons and checkboxes they wrap.
async function touchDesk(browser, control, root) {
  const page = await newPage(browser, phone)
  const record = report.at(-1)
  record.touchTargets = []
  async function measure(scope, selector) {
    const targets = await scope.locator(selector).evaluateAll(nodes => nodes.filter(node => node.getClientRects().length).map(node => {
      const { width, height } = node.getBoundingClientRect()
      return { kind: node.classList[0] || node.localName, width, height }
    }))
    record.touchTargets.push({ ...page.viewportSize(), selector, targets })
    assert(targets.length > 0 && targets.every(t => t.width >= 44 && t.height >= 44))
  }
  const edge = { position: { x: 3, y: 22 } }
  try {
    await connectDesk(page, control, root)
    await page.evaluate(() => document.fonts.ready)
    assert(await page.evaluate(() => matchMedia('(any-pointer: coarse) and (prefers-reduced-motion: reduce)').matches))
    const desk = page.locator('.hd-shell')
    for (const viewport of [{ width: 760, height: 540 }, { width: 640, height: 440 }, { width: 320, height: 568 }]) {
      await page.setViewportSize(viewport)
      await page.evaluate(() => window.scrollTo(0, 0))
      await shot(page, 'control-touch', { fullPage: false })
      await measure(desk, '.hd-top button, .hd-main-action, .hd-tabs button, .hd-toolbar button, .hd-search input, .hd-item button, .hd-switch, .hd-bottom button')
      assert(await button(page, '开启共享').evaluate(node => {
        const r = node.getBoundingClientRect()
        return r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth
          && node.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
      }))
    }
    await desk.locator('.hd-switch').tap(edge)
    await button(dialog(page, '暂停共享这项内容？'), '取消').tap()
    assert(await desk.locator('.hd-switch input').isChecked())
    await button(page, '设置').tap()
    const settings = dialog(page, '设置')
    const access = button(settings, '访问方式')
    await access.tap()
    const chat = settings.locator('.hd-toggle').filter({ hasText: '允许访客发送消息' })
    await chat.waitFor()
    await measure(settings, 'button, .hd-segments label, .hd-toggle')
    // A touch can leave :active before measure() runs. Hold a press on the
    // selected tab as well, so the minimum hit area is checked deterministically.
    const box = await access.boundingBox()
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    try {
      record.pressedTab = await access.evaluate(node => {
        const { width, height } = node.getBoundingClientRect()
        return { active: node.matches(':active'), width, height }
      })
      const { active, width, height } = record.pressedTab
      assert(active && width >= 44 && height >= 44)
    } finally {
      await page.mouse.up()
    }
    const before = await chat.locator('input').isChecked()
    await chat.tap(edge)
    assert.equal(await chat.locator('input').isChecked(), !before)
    await shot(page, 'control-touch-settings', { fullPage: false })
    await button(settings, '取消').tap()
    await button(page, '添加共享内容').tap()
    const add = dialog(page, '添加共享内容')
    await add.locator('.hd-segments label').filter({ hasText: '文件夹' }).tap(edge)
    const upload = add.locator('.hd-permissions label').filter({ hasText: '允许上传' })
    await upload.waitFor()
    await measure(add, 'button, .hd-segments label, .hd-permissions label')
    const enabled = await upload.locator('input').isChecked()
    await upload.tap(edge)
    assert.equal(await upload.locator('input').isChecked(), !enabled)
    await button(add, '取消').tap()
    assert.equal(await desk.locator('.hd-item').count(), 1)
  } finally {
    await page.close()
  }
}

async function quickInbox(browser, { page, origin, inbox }) {
  const path = await inboxLink(page, origin, '收件箱')
  assert.equal(await page.getByRole('img', { name: /二维码/ }).count(), 0)
  const visitor = await newPage(browser, phone)
  await visitor.goto(origin + path)
  await sendPublicFile(visitor, inbox, file('inbox.txt', 'Quick inbox\n'))
  await visitor.close()
  await cancelInboxTransfer(page, origin, path, inbox)
  await button(dialog(page, '传输'), '关闭').click()
}

// The general workspace and the loaded inbox can both expose a chat link.
// Wait for the new visitor session and the rendered upload-only destination
// before asking tap() to scroll, hit-test and activate the final navigation.
async function enterMessageInbox(page, origin, navigate, chatEnabled) {
  const [visit, list] = await Promise.all([
    page.waitForResponse(`${origin}/api/auth/visit`),
    page.waitForResponse(`${origin}/api/files/list?*`),
    navigate(),
  ])
  assert(visit.ok() && visit.request().method() === 'POST' && list.ok())
  const user = await visit.json()
  assert(user.authenticated && user.role === 'user' && user.authMethod === 'visitor' && user.access === 'open')
  assert(user.visitorChat === chatEnabled && user.sessionBinding?.trim())
  const inbox = await list.json()
  assert(inbox.canUpload && !inbox.canDownload && inbox.scannedEntries === 0)
  assert.deepEqual(inbox.entries, [])
  await page.waitForURL(`${origin}/files`)
  await page.getByRole('heading', { name: '收件箱', exact: true }).waitFor()
  await text(page, '只能发送文件，无法查看这里的内容。').waitFor()
  await button(page, '发送文件').waitFor()
  return user.sessionBinding
}

async function visitorMessages(browser, control, root) {
  const host = await newPage(browser)
  const visitor = await newPage(browser, phone)
  try {
    const desk = await connectDesk(host, control, root)
    await configure(desk, 'open')
    await startSharing(desk)
    const chat = link(visitor, '交流')
    const room = visitor.getByRole('region', { name: '交流', exact: true })
    const panel = dialog(host, '消息')
    const initial = await enterMessageInbox(visitor, desk.origin, () => visitor.goto(desk.origin), false)
    assert.equal(await chat.count(), 0)
    await visitor.goto(`${desk.origin}/chat`)
    await visitor.waitForURL(url => url.pathname === '/files')
    await button(visitor, '发送文件').waitFor()
    assert.equal(await room.count(), 0)

    await configure(desk, 'open', { visitorChat: true })
    const enabled = await enterMessageInbox(visitor, desk.origin, () => visitor.reload(), true)
    assert(enabled !== initial)
    await tap(chat)
    await visitor.waitForURL(`${desk.origin}/chat`)
    await text(room, '还没有消息').waitFor()
    const question = '请确认收到文件。'
    const answer = '文件已收到。'
    const field = { name: '消息内容', exact: true }
    const composer = room.getByRole('textbox', field)
    const send = button(room, '发送消息')
    await tap(composer)
    // Exercise a reduced editing viewport, not a physical phone keyboard.
    await visitor.setViewportSize({ width: phone.width, height: 510 })
    await composer.fill(question)
    await shot(visitor, 'visitor-chat-compose', { fullPage: false })
    assert(await composer.evaluate(el => el === document.activeElement))
    for (const control of [composer, send]) {
      assert(await control.evaluate(el => {
        const r = el.getBoundingClientRect()
        return r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth
          && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
      }))
    }
    await tap(send)
    await visitor.setViewportSize(phone)
    await text(room, question).waitFor()
    await button(host, '消息').click()
    await text(panel, question).waitFor()
    await panel.getByRole('textbox', field).fill(answer)
    await button(panel, '发送').click()
    await text(panel, answer).waitFor()
    await text(room, answer).waitFor()
    assert.equal(await text(room, '消息更新正常').count(), 0)
    assert.equal(await room.locator('.chat-history-control').count(), 0)
    for (const view of [room, panel]) {
      assert.equal(await view.locator('.chat-source-ip, .message-details').count(), 0)
      assert(!/(?:\d{1,3}\.){3}\d{1,3}|::1/.test(await view.textContent()))
    }
    // Only the synthetic conversation is captured, never the management URL.
    await shot(visitor, 'visitor-chat', { fullPage: false })
    await button(panel, '关闭').click()
    await visitor.goto('about:blank')

    await stopSharing(desk)
    const restarted = await startSharing(desk)
    assert(restarted.settings.visitorChat === true)
    const renewed = await enterMessageInbox(visitor, desk.origin, () => visitor.goto(desk.origin), true)
    assert(renewed !== enabled)
    await tap(chat)
    await visitor.waitForURL(`${desk.origin}/chat`)
    await text(room, '还没有消息').waitFor()
    await button(host, '消息').click()
    await text(panel, '还没有消息').waitFor()
    for (const view of [room, panel]) {
      assert.equal(await text(view, question).count(), 0)
      assert.equal(await text(view, answer).count(), 0)
    }
  } finally {
    await visitor.close()
    await host.close()
  }
}

async function checkQuickTarget(browser, root, desk) {
  const { page, origin, inbox } = desk
  await stopSharing(desk)

  const sample = file('sample-A.txt', 'Synthetic download fixture\n')
  const source = join(root, 'source')
  const destination = join(root, 'inbox-D')
  await mkdir(source)
  await mkdir(destination)
  await writeFile(join(source, sample.name), sample.buffer)
  const before = await readdir(inbox)
  // Each Apply now persists immediately. D must stay selected even if Go groups
  // the directories ahead of A; verify this before the row action selects D.
  await setResource(desk, { path: join(source, sample.name), name: sample.name, file: true })
  await setResource(desk, { path: destination, name: 'inbox-D' })
  assert.equal(await page.getByTestId('host-resource').count(), 3)
  for (const name of ['收件箱', sample.name, 'inbox-D']) await resource(page, name).waitFor()
  await startSharing(desk)
  assert.equal(await button(resource(page, 'inbox-D'), 'inbox-D').getAttribute('aria-pressed'), 'true')
  const path = await inboxLink(page, origin, 'inbox-D')
  const visitor = await newPage(browser, phone)
  const info = await visitor.request.get(`${origin}/t/${path.split('/').at(-1)}/info`)
  assert(info.ok())
  const target = await info.json()
  assert(target.valid && target.type === 'upload' && target.dirName === 'inbox-D')
  await visitor.goto(origin + path)
  const item = file('delivery.txt', 'For inbox D only\n')
  await sendPublicFile(visitor, destination, item)
  assert.deepEqual(await readdir(destination), [item.name])
  assert.deepEqual(await readdir(inbox), before)
  assert.deepEqual(await readdir(source), [sample.name])
  assert.deepEqual(await readFile(join(source, sample.name)), sample.buffer)
  await visitor.close()
  return { path, destination }
}

// The host has accepted the command, but the operator never gets its reply.
// Only a later state read can establish that it is safe to start sharing again.
async function loseStopReply(page, result) {
  const api = new URL('/control/api/', page.url()).href
  const force = api + 'stop-now'
  let accepted = false, posts = 0
  const withhold = async route => {
    if (route.request().method() !== 'POST') return route.continue()
    if (++posts === 1) {
      const response = await route.fetch({ maxRedirects: 0, maxRetries: 0 }).catch(() => null)
      accepted = response?.ok() && (await response.json().catch(() => null))?.ok === true
      await response?.dispose()
    }
    await route.abort('failed')
  }
  await page.route(force, withhold)
  try {
    const prompt = dialog(page, '停止共享？')
    const [failed] = await Promise.all([
      page.waitForEvent('requestfailed', req => req.url() === force && req.method() === 'POST'),
      page.waitForResponse(async response => {
        if (!accepted || response.url() !== api + 'state' || !response.ok()) return false
        const state = await response.json().catch(() => null)
        return state?.running === false && state.stopping === false && state.active === 0
      }),
      button(prompt, '立即停止').click(),
    ])
    assert(accepted && failed.failure())
    await prompt.waitFor({ state: 'detached' })
    await button(page, '开启共享').waitFor()
    assert(await button(page, '开启共享').isEnabled())
    assert.equal(await page.getByRole('alert').count(), 0)
    assert.equal(posts, 1)
    Object.assign(result, { posts, accepted, replyLost: true, stopped: true, startEnabled: true })
  } finally {
    await page.unroute(force, withhold)
  }
}

// A global stop and a single-file cancellation share this dialog. Check the
// actual targets at the small width too, not just the names in the wide shot.
async function narrowTransferActions(page, panel, globalAction, name) {
  const previous = page.viewportSize()
  try {
    await page.setViewportSize({ width: 320, height: 568 })
    await shot(page, name, { fullPage: false })
    assert(await panel.evaluate(el => el.scrollTop === 0 && el.scrollWidth <= el.clientWidth + 1))
    const targets = []
    for (const action of [button(panel, globalAction), button(panel.getByTestId('host-transfer'), '取消此项传输')]) {
      const target = await action.evaluate(el => {
        const rect = el.getBoundingClientRect()
        const visible = !el.disabled && el.scrollWidth <= el.clientWidth + 1
          && rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight
          && el.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
        return { label: el.textContent, width: rect.width, height: rect.height, visible }
      })
      assert(target.visible && target.width >= 44 && target.height >= 44)
      targets.push(target)
    }
    report.at(-1).narrowTransferActions = { ...page.viewportSize(), targets }
  } finally {
    await page.setViewportSize(previous)
  }
}

async function escalateStop(page, panel, progress, upload, inbox, fileSize, before, loseReply) {
  const api = new URL('/control/api/', page.url()).href
  const result = report.at(-1).stopEscalation = {}
  const [stage, ...other] = (await readdir(inbox)).filter(name => !before.includes(name))
  assert(other.length === 0 && /^\.upload-.+\.tmp$/.test(stage))
  const partial = await lstat(join(inbox, stage))
  assert(partial.isFile() && partial.size > 0 && partial.size <= fileSize / 2)
  result.stagedBytes = partial.size
  await button(panel, '关闭').click()
  // The task list polls separately. Wait for the home card to know about the
  // active upload before asking to stop, or it could legitimately skip the dialog.
  await button(page, '传输').locator('small').filter({ hasText: /^1$/ }).waitFor()
  await button(page, '停止共享').click()
  if (loseReply) return loseStopReply(page, result)
  const [stop, state] = await Promise.all([
    page.waitForResponse(api + 'stop'),
    page.waitForResponse(async response => {
      if (response.url() !== api + 'state' || !response.ok()) return false
      const snapshot = await response.json().catch(() => null)
      return snapshot?.stopping && snapshot.active === 1 && snapshot.waitingForTransfers === true
    }),
    button(dialog(page, '停止共享？'), '等待传输完成').click(),
  ])
  assert(stop.ok() && stop.request().method() === 'POST' && state.ok())
  const status = page.getByTestId('host-draining')
  await status.filter({ hasText: /^正在等待传输完成$/ }).waitFor()
  await button(page, '查看传输').click()
  await progress.waitFor()
  await panel.getByTestId('host-draining').filter({ hasText: /^正在等待传输完成$/ }).waitFor()
  await shot(page, 'control-waiting')
  result.waitingWithUpload = true

  const force = api + 'stop-now'
  // Drop the first command before it reaches the host. Require a fresh state
  // request after that failure, not a poll already on its way back.
  let dropped = false
  await page.route(force, route => {
    dropped = route.request().method() === 'POST'
    return route.abort('connectionfailed')
  }, { times: 1 })
  const [recheck] = await Promise.all([
    page.waitForRequest(req => dropped && req.url() === api + 'state'),
    button(panel, '立即停止共享').click(),
  ])
  const fresh = await recheck.response()
  assert(fresh?.ok())
  const current = await fresh.json()
  assert(current.stopping && current.waitingForTransfers && current.active === 1)
  await panel.getByRole('alert').filter({ hasText: /^无法确认停止请求是否生效，请重试。$/ }).waitFor()
  await panel.getByTestId('host-draining').filter({ hasText: /^正在等待传输完成$/ }).waitFor()
  await progress.waitFor()
  assert(await button(panel, '立即停止共享').isEnabled())
  assert(!upload.destroyed)
  await shot(page, 'control-stop-retry')
  await narrowTransferActions(page, panel, '立即停止共享', 'control-stop-retry')
  result.waitingAfterLostCommand = true
  result.retryAfterReadback = true

  // Hold the retry briefly, then dispatch the real command. This makes the
  // feedback observable even on a host that finishes in a single frame.
  const gate = Promise.withResolvers()
  const hold = async route => { await gate.promise; await route.continue() }
  await page.route(force, hold)
  try {
    const [request] = await Promise.all([page.waitForRequest(force), button(panel, '立即停止共享').click()])
    assert.equal(request.method(), 'POST')
    await panel.getByTestId('host-draining').filter({ hasText: /^正在停止共享$/ }).waitFor()
    assert(await button(panel, '立即停止共享').isDisabled())
    assert.equal(await text(page, '正在等待传输完成').count(), 0)
    await shot(page, 'control-interrupting')
    assert(!upload.destroyed)
    result.feedbackBeforeDispatch = true
    gate.resolve()
    const response = await request.response()
    assert(response?.ok())
    await panel.getByTestId('host-transfers-empty').waitFor()
    await status.waitFor({ state: 'detached' })
    await button(panel, '关闭').click()
    await button(page, '开启共享').waitFor()
    result.stopped = true
  } finally {
    gate.resolve()
    await page.unroute(force, hold)
  }
}

// Quit blocks on the partial upload. Forward the UI's one real command, then
// drop the browser's connection only once the host has stopped admission.
async function losePendingQuit(page, origin, panel, progress, waitForExit) {
  const api = new URL('/control/api/', page.url()).href
  const quit = api + 'quit', force = api + 'stop-now'
  const result = report.at(-1).quitReadback = { quitPosts: 0, interrupts: 0 }
  const ready = async signal => {
    const res = await fetch(origin + '/api/health/ready', { redirect: 'error', signal })
    const body = await res.json()
    assert(res.status === 200 && body.ready === true || res.status === 503 && body.ready === false)
    return body.ready
  }
  await button(panel, '关闭').click()
  await button(page, '退出程序').click()
  assert(await ready(AbortSignal.timeout(3000)))
  const drop = Promise.withResolvers()
  const upstream = Promise.withResolvers()
  page.on('request', req => {
    if (req.method() === 'POST' && req.url() === force) result.interrupts++
  })
  await page.route(quit, async route => {
    if (++result.quitPosts === 1 && route.request().method() === 'POST') {
      upstream.resolve(route.fetch({ maxRedirects: 0, maxRetries: 0, timeout: 25_000 }).catch(() => null))
      await drop.promise
    }
    await route.abort('failed')
  })
  try {
    await Promise.all([page.waitForRequest(quit), button(dialog(page, '退出文件传输台？'), '确认退出').click()])
    const limit = AbortSignal.timeout(5000)
    while (await ready(limit)) await delay(40, undefined, { signal: limit })
    const [lost, read] = await Promise.all([
      page.waitForEvent('requestfailed', req => req.url() === quit),
      page.waitForRequest(api + 'state'),
      drop.resolve(),
    ])
    const response = await read.response()
    assert(lost.failure() && response?.ok())
    const state = await response.json()
    assert(state.exiting === true && state.stopping && state.waitingForTransfers && state.active === 1)
    result.acceptedBeforeDisconnect = true
    const waiting = page.getByTestId('host-draining').filter({ hasText: /^正在等待传输完成$/ })
    await waiting.waitFor()
    await progress.waitFor()
    assert(await button(panel, '取消此项传输').isEnabled())
    await button(panel, '立即停止并退出').waitFor()
    await button(panel, '关闭').click()
    await waiting.waitFor()
    assert(await button(page, '退出程序').isDisabled())
    assert(await button(page, '立即停止并退出').isEnabled())
    assert.equal(await page.getByText(/无法连接本机程序|程序已退出/).count(), 0)
    await button(page, '传输').click()
    await progress.waitFor()
    await shot(page, 'control-quit-recovered')
    assert.equal(result.interrupts, 0)
    const [stop] = await Promise.all([page.waitForResponse(force), button(panel, '立即停止并退出').click()])
    assert(stop.ok() && (await stop.json()).ok === true)
    const final = await upstream.promise
    assert(final?.ok() && (await final.json()).ok === true)
    await final.dispose()
    await waitForExit()
    assert.equal(result.quitPosts, 1)
    assert.equal(result.interrupts, 1)
    result.cleanExit = true
  } finally {
    drop.resolve()
  }
}

async function cancelInboxTransfer(page, origin, path, inbox, { quitting = false, stopFault, waitForExit } = {}) {
  const before = await readdir(inbox)
  const fileName = quitting ? 'cancel-during-quit.txt' : 'cancel-me.txt'
  const fileSize = 1024 * 1024
  const ticket = await fetch(`${origin}/t/${path.split('/').at(-1)}/upload-lease`, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileName, fileSize }), redirect: 'error', signal: AbortSignal.timeout(10_000),
  })
  assert(ticket.ok)
  const { lease, operationToken, rawUploadUrl } = await ticket.json()
  assert(lease && operationToken && rawUploadUrl === '/t/upload-raw-by-lease')

  // Send only half the declared body. The server has real bytes in its staging
  // file, but cannot finish before the operator cancels or stops sharing.
  const deadline = AbortSignal.timeout(30_000)
  const upload = request(origin + rawUploadUrl, {
    method: 'POST', signal: deadline,
    headers: { Origin: origin, Authorization: `Bearer ${lease}`, 'Content-Length': fileSize },
  })
  // A socket error alone never proves cancellation. Check the receipt normally,
  // or the pending quit and successful cancellation when the service drains.
  upload.on('error', () => {})
  const closed = new Promise(resolve => upload.once('close', resolve))
  try {
    upload.write(Buffer.alloc(fileSize / 2, 65))
    await button(page, '传输').click()
    const panel = dialog(page, '传输')
    const transfer = panel.getByTestId('host-transfer').filter({ hasText: fileName })
    const progress = transfer.locator('progress[value]:not([value="0"])')
    await progress.waitFor()
    const cancelFile = button(transfer, '取消此项传输')
    assert.equal(await cancelFile.evaluate(el => document.getElementById(el.getAttribute('aria-describedby'))?.textContent), fileName)
    if (stopFault === 'quit') {
      await losePendingQuit(page, origin, panel, progress, waitForExit)
      await closed
      assert(!deadline.aborted)
      assert.deepEqual(await readdir(inbox), before)
      report.at(-1).quitReadback.inboxRestored = true
      return
    }
    if (stopFault) {
      await escalateStop(page, panel, progress, upload, inbox, fileSize, before, stopFault === 'reply')
      await closed
      assert(!deadline.aborted)
      assert.deepEqual(await readdir(inbox), before)
      report.at(-1).stopEscalation.inboxRestored = true
      return
    }
    let quitResponse
    let quitSettled = false
    if (quitting) {
      await button(panel, '关闭').click()
      await button(page, '退出程序').click()
      const quitUrl = new URL('/control/api/quit', page.url()).href
      quitResponse = page.waitForResponse(quitUrl, { timeout: 25_000 })
        .catch(() => null)
        .finally(() => { quitSettled = true })
      const [quit] = await Promise.all([
        page.waitForRequest(quitUrl),
        button(dialog(page, '退出文件传输台？'), '确认退出').click(),
      ])
      assert.equal(quit.method(), 'POST')
      // The quit flow must reopen the live transfer list without another click.
      await page.getByTestId('host-draining').filter({ hasText: '正在等待传输完成' }).first().waitFor()
      await progress.waitFor()
      // With quit still pending there is no fresh state snapshot. An unreachable
      // stop endpoint cannot tell the operator whether the host acted or not.
      const force = new URL('/control/api/stop-now', page.url()).href
      await page.route(force, route => route.abort('connectionfailed'), { times: 1 })
      const [lost] = await Promise.all([
        page.waitForEvent('requestfailed', request => request.url() === force && request.method() === 'POST'),
        button(panel, '立即停止并退出').click(),
      ])
      assert(lost.failure())
      const unknown = page.getByTestId('host-draining').filter({ hasText: /^暂时无法确认停止进度$/ })
      await unknown.waitFor()
      const retry = panel.getByRole('alert').filter({ hasText: /^无法确认停止请求是否生效，请重试。$/ })
      await retry.waitFor()
      assert.equal(await page.getByText(/无法连接本机程序/).count(), 0)
      assert(!quitSettled && !upload.destroyed && await button(panel, '立即停止并退出').isEnabled())
      await shot(page, 'control-quit-uncertain')
      await narrowTransferActions(page, panel, '立即停止并退出', 'control-quit-uncertain')
      await button(panel, '关闭').click()
      await unknown.waitFor()
      await button(page, '立即停止并退出').waitFor()
      await button(page, '传输').click()
      await panel.getByTestId('host-draining').filter({ hasText: /^暂时无法确认停止进度$/ }).waitFor()
      await retry.waitFor()
      assert(await button(panel, '立即停止并退出').isEnabled())
      await progress.waitFor()
      report.at(-1).quitInterrupt = { requestDropped: true, unknownAfterReopen: true, retryEnabled: true, retryNotice: true }
    } else {
      await shot(page, 'control-transfer-active')
    }
    await cancelFile.click()
    const cancelUrl = new URL('/control/api/cancel', page.url()).href
    assert(!upload.destroyed && !quitSettled)
    const [pendingAtCancel, response] = await Promise.all([
      page.waitForRequest(cancelUrl).then(req => req.method() === 'POST' && !quitSettled),
      page.waitForResponse(cancelUrl),
      button(dialog(page, '取消传输？'), '确认取消').click(),
    ])
    assert(pendingAtCancel)
    assert(response.ok())
    if (!quitting) await panel.getByTestId('host-transfers-empty').filter({ hasText: '暂无传输任务' }).waitFor()
    await closed
    assert(!deadline.aborted)
    if (quitting) {
      const result = await quitResponse
      assert(result?.ok())
      assert.equal(await result.finished(), null)
      assert.deepEqual(await readdir(inbox), before)
      return
    }
    const receipt = await fetch(`${origin}/t/upload-operation`, {
      headers: { Origin: origin, Authorization: `Bearer ${operationToken}` },
      redirect: 'error', signal: AbortSignal.timeout(10_000),
    })
    assert(receipt.ok)
    const operation = await receipt.json()
    assert.equal(operation.state, 'cancelled')
    assert(!operation.fileName)
    assert.deepEqual(await readdir(inbox), before)
  } finally {
    upload.destroy()
  }
}

// Only this isolated, offline profile records video. It runs before any desktop
// process exists and serves the built UI and fake identity entirely in memory.
async function qrPreview(browser) {
  const options = {
    viewport: desktop, locale: 'zh-CN', colorScheme: 'light', reducedMotion: 'no-preference',
    serviceWorkers: 'block', offline: true,
  }
  const page = await browser.newPage({ ...options, recordVideo: { dir: process.env.TMPDIR, size: desktop } })
  monitor(page)
  const video = page.video()
  try {
    await exerciseQr(page, true)
  } finally {
    await page.close()
    await video.saveAs(join(output, 'control-qr-fixture.webm'))
    await video.delete()
  }

  // Run sequentially, with the encoder closed. The blank-page baseline isolates
  // headless scheduling from the idle ring, which itself paints continuously.
  const comparison = await browser.newPage(options)
  monitor(comparison)
  try {
    const record = report.at(-1)
    record.motionViewport = desktop
    record.idleBlank = await idleFrames(comparison, 'headless Chromium, blank page, no recording')
    await exerciseQr(comparison, false)
  } finally {
    await comparison.close()
  }
}

async function tabTo(page, target) {
  await target.waitFor()
  for (let n = 0; n < 40; n++) {
    await page.keyboard.press('Tab')
    if (await target.evaluate(el => el.matches(':focus-visible'))) return
  }
  assert.fail('Control was not reachable by keyboard')
}

function frameStats(intervals, environment) {
  const rounded = ms => Math.round(ms * 10) / 10
  const sorted = [...intervals].sort((a, b) => a - b)
  const percentile = p => sorted.length ? rounded(sorted[Math.ceil(sorted.length * p) - 1]) : null
  return {
    environment, rafIntervalsMs: intervals.map(rounded), medianMs: percentile(.5), p95Ms: percentile(.95), maxMs: percentile(1),
  }
}

async function idleFrames(page, environment) {
  const intervals = await page.evaluate(() => new Promise(resolve => {
    const intervals = []
    let previous, frame
    function sample(time) {
      if (previous !== undefined) intervals.push(time - previous)
      previous = time
      frame = requestAnimationFrame(sample)
    }
    frame = requestAnimationFrame(sample)
    setTimeout(() => { cancelAnimationFrame(frame); resolve(intervals) }, 1500)
  }))
  return frameStats(intervals, environment)
}

// Sample only the synthetic page. The first frame showing changed button state
// is a headless response proxy, not a device input-to-display measurement.
async function observeOpening(start) {
  return start.evaluateHandle(button => {
    const lens = document.querySelector('.ft-optics .lens')
    const label = button.innerText
    const transforms = new Set()
    const intervals = []
    let frame, previous, firstResponseMs, started = false, ended = false
    lens.addEventListener('animationstart', () => { started = true }, { once: true })
    lens.addEventListener('animationend', () => { ended = true }, { once: true })
    button.addEventListener('click', () => {
      const activated = performance.now()
      function sample(time) {
        if (previous !== undefined) intervals.push(time - previous)
        previous = time
        if (firstResponseMs == null && (button.getAttribute('aria-disabled') === 'true' || button.innerText !== label)) {
          firstResponseMs = performance.now() - activated
        }
        if (lens.parentElement.classList.contains('lit')) transforms.add(getComputedStyle(lens).transform)
        frame = requestAnimationFrame(sample)
      }
      frame = requestAnimationFrame(sample)
    }, { capture: true, once: true })
    return () => {
      cancelAnimationFrame(frame)
      return {
        intervals, firstResponseMs: Number.isFinite(firstResponseMs) ? Math.round(firstResponseMs * 10) / 10 : null,
        ringAnimationStarted: started, ringAnimationEnded: ended, distinctRingTransforms: transforms.size,
      }
    }
  })
}

async function exerciseQr(page, recording) {
  const origin = 'http://192.0.2.9:21990'
  const ip = '192.0.2.10'
  const address = `http://${ip}:17878`
  const settings = {
    mode: 'quick', access: 'open', host: '192.0.2.9', port: 17878, autoHost: false, username: '', remoteAdmin: false,
    revision: 'demo-revision',
    uploadMaxMB: 100, uploadMaxFileMB: 50,
    resources: [{ id: 'inbox', name: '收件箱', path: '/demo/inbox', type: 'directory', allowUpload: true, allowDownload: false }],
  }
  let running = false
  let links = 0
  await page.context().route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== origin) return route.abort()
    const path = url.pathname === '/control' ? '/index.html' : url.pathname
    if (/^\/(index\.html|appearance\.js|workbench-mark\.svg|assets\/[\w.-]+\.(js|css|woff2|svg))$/.test(path)) {
      return route.fulfill({ path: join('../../frontend/dist', path) })
    }
    if (!path.startsWith('/control/api/')) return route.abort()
    const action = path.slice('/control/api/'.length)
    let json = { ok: true }
    switch (action) {
      case 'exchange': json = { session: 'preview-only' }; break
      case 'storage': json = { root: '/demo', portable: '/demo', system: '/demo', fixed: true, existing: true }; break
      case 'system': json = { platform: 'linux', version: 'preview', autostartSupported: false }; break
      case 'inbox': json = { items: [], path: '/demo/inbox', truncated: false }; break
      case 'transfers': json = { items: [] }; break
      case 'state':
        json = {
          settings, running, stopping: false, active: 0, inbox: '/demo/inbox', adminConfigured: false, guestEnabled: false,
          managementId: running ? 'preview-live' : 'preview-idle', interfaces: ['192.0.2.9', ip], addresses: running ? [address] : [],
        }
        break
      case 'save': settings.host = request.postDataJSON().host; break
      case 'start': running = settings.host === ip; break
      case 'stop': running = false; break
      case 'link':
        if (!running || request.postDataJSON().kind !== 'upload') return route.abort()
        assert.deepEqual(request.postDataJSON(), {
          id: 'inbox', kind: 'upload', expected: settings.resources[0], managementId: 'preview-live', ttlMinutes: 30, maxUses: 3,
        })
        links++
        json = { path: '/share/preview-only' }
        break
      default: return route.abort()
    }
    await route.fulfill({ json })
  })
  await page.goto(`${origin}/control#key=preview-only`)
  assert(await page.evaluate(() => matchMedia('(prefers-reduced-motion: no-preference)').matches))
  const start = button(page, '开启共享')
  await start.waitFor()
  await page.evaluate(() => document.fonts.ready)
  // Real-time holds preserve the optical transition in both directions. Never
  // freeze animations or use a reduced-motion screenshot as evidence of motion.
  await page.waitForTimeout(1400)
  await tabTo(page, button(page, '设置'))
  await page.keyboard.press('Enter')
  const network = dialog(page, '设置')
  const binding = network.getByLabel('本机 IP 地址', { exact: true })
  await tabTo(page, binding)
  await page.keyboard.press('Control+a')
  await page.keyboard.type(ip, { delay: 60 })
  assert.equal(await binding.inputValue(), ip)
  await button(network, '保存设置').click()
  await network.waitFor({ state: 'hidden' })
  assert.equal(settings.host, ip)
  await tabTo(page, start)
  await page.waitForTimeout(550)
  if (!recording) report.at(-1).idleFixture = await idleFrames(page, 'headless Chromium, sharing off, no recording')
  const opening = await observeOpening(start)
  await page.keyboard.press('Enter')
  const code = page.getByRole('img', { name: '局域网共享二维码' })
  await code.evaluate(image => image.decode())
  await code.waitFor()
  assert.equal(links, 0)
  await page.waitForTimeout(1500)
  const { intervals, ...events } = await opening.evaluate(stop => stop())
  await opening.dispose()
  const environment = recording ? 'headless Chromium, recording WebM' : 'headless Chromium, no recording'
  const motion = { ...frameStats(intervals, environment), ...events }
  report.at(-1)[recording ? 'motion' : 'motionUnrecorded'] = motion
  assert(motion.firstResponseMs !== null && motion.rafIntervalsMs.length > 0)
  assert(motion.ringAnimationStarted && motion.ringAnimationEnded && motion.distinctRingTransforms > 1)
  if (!recording) return // Same opening, without duplicating screenshots or testing theme changes twice.
  const mainQr = await code.getAttribute('src')
  await shot(page, 'control-qr-fixture')
  const dark = button(page, '深色')
  await tabTo(page, dark)
  await page.keyboard.press('Space')
  await page.locator('html[data-theme=dark]').waitFor({ state: 'attached' })
  assert.equal(await dark.getAttribute('aria-pressed'), 'true')
  assert(await dark.evaluate(el => el.matches(':focus-visible')))
  await page.waitForTimeout(850)
  await page.keyboard.press('Tab')
  assert(await button(page, '跟随系统').evaluate(el => el.matches(':focus-visible')))
  assert(await code.isVisible())
  assert.equal(links, 0)
  await page.waitForTimeout(550)
  await inboxLink(page, address, '收件箱')
  assert.equal(links, 1)
  assert(await code.getAttribute('src') === mainQr)
  await tabTo(page, button(page, '停止共享'))
  await page.keyboard.press('Enter')
  await start.waitFor()
  await code.waitFor({ state: 'hidden' })
  await page.waitForTimeout(1400)
  await previewDrop(page)
}

// Exercise Chromium's file drag pipeline in both the offline recording and
// the live desktop. Keep the source files until the dialog is resolved.
async function dropFiles(page, files, { recording = false } = {}) {
  const session = await page.context().newCDPSession(page)
  try {
    const target = page.locator('.hd-dropzone')
    await target.scrollIntoViewIfNeeded()
    const box = await target.boundingBox()
    const drag = type => session.send('Input.dispatchDragEvent', {
      type, x: box.x + box.width / 2, y: box.y + box.height / 2,
      data: { items: [], files, dragOperationsMask: 1 },
    })
    await drag('dragEnter')
    await drag('dragOver')
    await page.locator('.hd-library.is-dragging').waitFor()
    if (recording) await page.waitForTimeout(700)
    await drag('drop')
    await dialog(page, '导入文件').waitFor()
  } finally {
    await session.detach()
  }
}

async function previewDrop(page) {
  const folder = await mkdtemp(join(scratch, 'drag-'))
  try {
    const names = ['行程安排.txt', 'packing-list.txt']
    const files = names.map(name => join(folder, name))
    for (const file of files) await writeFile(file, 'demo', { flag: 'wx' })
    await dropFiles(page, files, { recording: true })
    const modal = dialog(page, '导入文件')
    for (const name of names) await modal.getByText(name, { exact: false }).waitFor()
    await page.waitForTimeout(900)
    await button(modal, '取消').click()
    await modal.waitFor({ state: 'hidden' })
    assert.equal(await page.locator('.hd-item').count(), 1)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}

async function importedDownload(browser, desk, { dropRoot } = {}) {
  const item = file('outgoing.txt', 'Desktop to visitor — 文件副本\n')
  await configure(desk, 'password')
  const { page } = desk
  if (dropRoot) {
    const source = join(dropRoot, item.name)
    await writeFile(source, item.buffer, { flag: 'wx' })
    await checkUndoAddition(desk, source, item)
    report.at(-1).undo = { originalUnchanged: true, previousSharesRestored: true, hiddenBySearchCleared: true, canonicalReceiptMatched: true }
    await page.getByRole('searchbox', { name: '搜索名称或路径' }).fill('未匹配的共享名称')
    await text(page, '没有找到匹配的共享内容').waitFor()
    await dropFiles(page, [source])
  } else {
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'), button(page, '拖入文件或文件夹，点此导入文件副本').click(),
    ])
    await chooser.setFiles(item)
  }
  const id = await confirmImportCopy(desk, item)
  if (dropRoot) {
    assert.equal(await page.getByRole('searchbox', { name: '搜索名称或路径' }).inputValue(), '')
    assert.equal(await button(resource(page, item.name), item.name).getAttribute('aria-pressed'), 'true')
    await rm(join(dropRoot, item.name)) // Download must come from the saved copy.
  }
  const issued = desk.issued
  await startSharing(desk)
  const visitor = await newPage(browser, phone)
  try {
    await downloadCopy(visitor, desk.origin, item, id)
    assert.equal(desk.issued, issued)
    if (dropRoot) report.at(-1).dragImport = { sourceRemoved: true, matchedBytes: item.buffer.length, hiddenBySearchCleared: true }
  } finally {
    await visitor.close()
  }
  await stopSharing(desk)
}

async function createDeskMember(page, username) {
  const secret = password()
  await button(page, '账号').click()
  const accounts = dialog(page, '账号')
  await button(accounts, '新建账号').click()
  const create = dialog(page, '新建账号')
  await create.getByRole('textbox', { name: '账号', exact: true }).fill(username)
  await create.getByLabel('密码', { exact: true }).fill(secret)
  await button(create, '新建账号').click()
  await create.waitFor({ state: 'hidden' })
  await text(accounts, username).waitFor()
  await button(accounts, '关闭').click()
  await accounts.waitFor({ state: 'hidden' })
  return { username, secret }
}

// Interoperate with the freshly paired 160-bit Base32 key like a phone
// authenticator. No request bodies, keys, codes or pairing images are saved.
function authenticatorCode(secret) {
  assert(/^[A-Z2-7]{32}$/.test(secret))
  const bits = Array.from(secret, c => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('')
  const key = Buffer.from(bits.match(/.{8}/g).map(byte => parseInt(byte, 2)))
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)))
  const mac = createHmac('sha1', key).update(counter).digest()
  return String((mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1000000).padStart(6, '0')
}

async function pairedLogin(mobile, desk, _root, shot) {
  const { page, origin } = desk
  await configure(desk, 'accounts', { localOnly: true })
  const member = await createDeskMember(page, 'paired-login-member')
  const form = dialog(page, '设置')
  const openAccess = async () => {
    await button(page, '设置').click()
    await button(form, '访问方式').click()
  }
  await openAccess()
  const toggle = form.getByRole('switch', { name: '允许使用动态验证码', exact: true })
  assert(!await toggle.isChecked())
  await toggle.check()
  await form.getByRole('img', { name: '绑定验证器二维码' }).waitFor()
  await button(form, '手动输入密钥').click()
  const secret = await form.locator('#hd-totp-secret').inputValue()
  await form.locator('#hd-totp-code').fill(authenticatorCode(secret))
  await saveTotp(desk, form, true)
  await startSharing(desk)
  const account = await newPage(mobile.context().browser())
  try {
    for (const device of [mobile, account]) {
      await device.goto(origin)
      await device.getByRole('tab', { name: '账号登录', exact: true }).waitFor()
      await device.getByRole('tab', { name: '动态验证码', exact: true }).waitFor()
      assert.equal(await device.getByRole('tab').count(), 2)
    }
    await login(account, member.username, member.secret, '/files')
    const before = (await accountSession(account, origin)).user
    assert(before.authMethod === 'account' && before.username === member.username)
    const loginURL = mobile.url()
    await mobile.getByRole('tab', { name: '动态验证码', exact: true }).click()
    const field = mobile.locator('#login-panel-totp input[autocomplete=one-time-code]')
    await field.waitFor()
    assert(mobile.url() === loginURL && !await mobile.locator('[autocomplete=username], [autocomplete=current-password]').count())
    await shot(mobile, 'login-totp')
    await field.fill(authenticatorCode(secret))
    await button(mobile, '登录').click()
    await mobile.waitForURL(url => url.pathname === '/files')
    const { user } = await accountSession(mobile, origin)
    assert(user.role === 'user' && user.authMethod === 'totp' && !user.username)
    await openAccess()
    await text(form, '已绑定验证器').waitFor()
    assert(await toggle.isChecked() && !await form.locator('.hd-pairing').count())
    await shot(page, 'control-totp-enabled')
    await toggle.uncheck()
    await saveTotp(desk, form, false)
    assert.equal((await mobile.request.get(`${origin}/api/auth/me`)).status(), 401)
    assert.equal((await accountSession(account, origin)).user.sessionBinding, before.sessionBinding)
    await mobile.goto(origin)
    await mobile.getByRole('tab', { name: '账号登录', exact: true }).waitFor()
    assert.equal(await mobile.getByRole('tab', { name: '动态验证码', exact: true }).count(), 0)
    await stopSharing(desk)
    return { paired: true, sameLoginPage: true, passwordLogin: true, codeOnlyLogin: true,
      adminDisabled: true, disabledCodeSessionRejected: true, personalSessionRetained: true }
  } finally {
    await account.close()
  }
}

async function localAccount(browser, desk) {
  const { page, origin } = desk
  await configure(desk, 'accounts', { localOnly: true })
  const { username, secret } = await createDeskMember(page, 'desk-member')

  await setInboxAccess(desk, username, shot)
  const inbox = desk.state.inbox
  const item = file('assignment.txt', 'Second submission\n')
  const existing = 'First submission\n'
  await writeFile(join(inbox, item.name), existing, { flag: 'wx' })
  const state = await startSharing(desk)
  assert(state.settings.access === 'accounts' && state.settings.remoteAdmin === false && !state.adminConfigured)
  assert.equal(await button(resource(page, '收件箱'), '生成收件链接').count(), 0)
  const web = await newPage(browser)
  try {
    const [response] = await Promise.all([web.waitForResponse(`${origin}/api/auth/options`), web.goto(origin)])
    assert(response.ok())
    const options = await response.json()
    assert(options.accountLoginEnabled === true && options.adminLoginEnabled === false)
    await web.getByRole('tab', { name: '账号登录', exact: true }).waitFor()
    assert.equal(await web.getByRole('tab', { name: '管理员', exact: true }).count(), 0)
    const [listing] = await Promise.all([
      web.waitForResponse(`${origin}/api/files/list?*`), login(web, username, secret, '/files'),
    ])
    assert(listing.ok())
    const contents = await listing.json()
    assert(contents.canUpload && !contents.canDownload && contents.scannedEntries === 0)
    assert.deepEqual(contents.entries, [])
    const { user } = await accountSession(web, origin)
    assert(user.role === 'user' && user.authMethod === 'account' && !user.hostGuest && user.username === username)
    const [chooser] = await Promise.all([web.waitForEvent('filechooser'), button(web, '发送文件').click()])
    await chooser.setFiles(item)
    await button(web, '开始上传').click()
    const receipt = web.locator('.upload-queue [data-status=success]')
    await receipt.waitFor()
    const saved = await receipt.locator('strong').innerText()
    assert(saved && saved !== item.name && !/[\\/]/.test(saved))
    await text(receipt, '已保存到 收件箱').waitFor()
    assert.deepEqual(await readFile(join(inbox, saved)), item.buffer)
    assert.equal(await readFile(join(inbox, item.name), 'utf8'), existing)
    await confirmDelivery({ page, inbox }, saved)
    await shot(web, 'account-renamed-receipt')
    report.at(-1).inbox = { selectedAccounts: 1, previousEntriesShown: contents.entries.length, renamedCopyMatched: true }
    await button(web, '设置').click()
    const settings = dialog(web, '设置')
    await link(settings, '账号设置').waitFor()
    assert.equal(await settings.getByRole('navigation', { name: '管理', exact: true }).count(), 0)
    assert.equal(await settings.locator('a[href="/config"], a[href="/users"]').count(), 0)
  } finally {
    await web.close()
  }
  await stopSharing(desk)
  await setInboxAccess(desk, null, shot)
  return { username, secret }
}

async function privateCopy(browser, desk, root, restart) {
  const { page, origin } = desk
  await configure(desk, 'accounts', { localOnly: true })
  const first = await createDeskMember(page, 'reader-one')
  const second = await createDeskMember(page, 'reader-two')
  await startSharing(desk)
  const item = file('单独发送.txt', '只发给选中的账号。\n')
  const log = report.at(-1).privateCopy = { phases: [] }
  async function checkPhones(phase, saved, recipient, expected = item) {
    const stage = { phase, visible: [], matchedBytes: 0 }
    log.phases.push(stage)
    for (const [index, account] of [first, second].entries()) {
      const mobile = await newPage(browser, phone)
      try {
        await mobile.goto(`${origin}/account`)
        await login(mobile, account.username, account.secret, '/account')
        const { user } = await accountSession(mobile, origin)
        assert(user.username === account.username && user.authMethod === 'account')
        const [response] = await Promise.all([mobile.waitForResponse(`${origin}/api/dirs`), mobile.goto(`${origin}/files`)])
        assert(response.ok() && await response.request().headerValue('X-Session-Binding') === user.sessionBinding)
        const dirs = await response.json()
        const entry = dirs.find(dir => dir.id === saved.id)
        assert(dirs.some(dir => dir.id === 'inbox') && dirs.every(dir => !dir.root && !dir.accountAccess))
        assert.equal(!!entry, account === recipient)
        const download = button(mobile, `下载 ${expected.name}`)
        if (!entry) {
          await text(mobile.locator('.file-target'), '收件箱').waitFor()
          assert.equal(await download.count(), 0)
          continue
        }
        stage.visible.push(index + 1)
        const [lease, copy] = await Promise.all([
          mobile.waitForResponse(`${origin}/api/files/download-lease`), mobile.waitForEvent('download'), tap(download),
        ])
        const target = lease.request().postDataJSON()
        assert(lease.ok() && target.dirId === saved.id && target.path === '' && entry.resourceVersion && entry.resourceVersion === target.resourceVersion)
        assert.equal(await lease.request().headerValue('X-Session-Binding'), user.sessionBinding)
        assert.deepEqual(await readFile(await copy.path()), expected.buffer)
        stage.matchedBytes = expected.buffer.length
      } finally {
        await mobile.close()
      }
    }
  }

  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), button(page, '拖入文件或文件夹，点此导入文件副本').click()])
  await chooser.setFiles(item)
  const form = dialog(page, '导入文件')
  const picker = panel => panel.getByRole('group', { name: '访问范围', exact: true })
  const choose = (panel, account) => picker(panel).getByRole('checkbox', { name: account.username, exact: true }).check()
  const submit = button(form, '导入')
  await picker(form).getByRole('radio', { name: '指定账号', exact: true }).check()
  assert(await submit.isDisabled())
  await choose(form, first)
  await form.getByText(/所选账号和管理员可下载本次导入的所有副本/).waitFor()
  await shot(page, 'desk-private-import')
  const saved = await savePrivateFile(desk, submit, item)
  log.initialReceiptAndSelectionMatched = true
  await checkPhones('imported', saved, first)
  const row = resource(page, item.name)
  const toggle = row.getByRole('switch', { name: `共享 ${item.name}`, exact: true })
  await toggle.click()
  const paused = await savePrivateFile(desk, button(dialog(page, '暂停共享这项内容？'), '确认暂停'), item,
    { previous: saved, paused: true })
  await button(row, '更改访问范围').click()
  const editor = dialog(page, '更改访问范围')
  const apply = button(editor, '应用')
  await button(picker(editor), `移除 ${first.username}`).click()
  assert(await apply.isDisabled())
  await choose(editor, second)
  await editor.getByText(/保存不会恢复共享/).waitFor()
  await editor.getByText(/访问范围：指定账号（1）和管理员；移除 1 个账号，新增 1 个账号/).waitFor()
  await shot(page, 'desk-paused-audience')
  const changed = await savePrivateFile(desk, apply, item, { previous: paused, paused: true, changeMember: true })
  await checkPhones('changed-while-paused', changed, null)
  await stopSharing(desk)
  await button(page, '退出程序').click()
  const [quit] = await Promise.all([
    page.waitForResponse(`${desk.api}/quit`), button(dialog(page, '退出文件传输台？'), '确认退出').click(),
  ])
  assert(quit.ok() && quit.request().method() === 'POST' && (await quit.json()).ok === true)
  await page.getByRole('heading', { name: '程序已退出', exact: true }).waitFor()
  await page.close()
  const control = await restart()
  const reopened = await newPage(browser)
  try {
    const next = await connectDesk(reopened, control, root, desk.port)
    assert.equal(next.origin, origin)
    assert.deepEqual(next.state.settings.resources.filter(entry => entry.id === saved.id), [changed])
    const resume = resource(reopened, item.name).getByRole('switch', { name: `共享 ${item.name}`, exact: true })
    assert(!await resume.isChecked())
    log.pausedSelectionSurvivedRestart = true
    await startSharing(next)
    await checkPhones('reopened-while-paused', changed, null)
    await resume.click()
    const active = await savePrivateFile(next, button(dialog(reopened, '恢复共享这项内容？'), '确认恢复'), item, { previous: changed })
    await checkPhones('resumed', active, second)

    // Only the incoming shell selection is simulated. The file, accounts,
    // confirmation, save receipt and both readers use the running desktop.
    const source = file('只共享原件.txt', 'Shared in place.\n')
    const original = join(root, source.name)
    await writeFile(original, source.buffer, { flag: 'wx' })
    const before = await readdir(next.outbox, { recursive: true })
    const system = `${next.api}/system`
    // A hidden desktop polls every 12s, the same as our normal click timeout.
    // Observe the injected selection separately from the actual button action.
    await Promise.all([
      reopened.waitForResponse(async response => response.url() === system && response.ok()
        && (await response.json()).pendingFile === original, { timeout: 25_000 }),
      reopened.route(system, async route => {
        const response = await route.fetch()
        await route.fulfill({ response, json: { ...await response.json(), pendingFile: original } })
      }, { times: 1 }),
    ])
    const pending = reopened.locator('[aria-label="待分享文件"]')
    await text(pending, original).waitFor()
    await button(pending, '添加到共享文件').click()
    const confirm = dialog(reopened, '共享原文件')
    await text(confirm, original).waitFor()
    await picker(confirm).getByRole('radio', { name: '指定账号', exact: true }).check()
    await choose(confirm, first)
    await confirm.getByText(/所选账号和管理员可下载/).waitFor()
    await shot(reopened, 'desk-original-audience')
    const direct = await savePrivateFile(next, button(confirm, '确认添加'), source, { original })
    await pending.waitFor({ state: 'hidden' })
    assert.deepEqual((await readdir(next.outbox, { recursive: true })).sort(), before.sort())
    assert.deepEqual(await readFile(active.path), item.buffer)
    assert.notEqual(direct.accountAccess.members[0], active.accountAccess.members[0])
    await checkPhones('simulated-shell-original', direct, first, source)
    log.originalPathMatchedWithoutCopy = true
    await stopSharing(next)
  } finally {
    await reopened.close()
  }
}

async function startService(desk, root) {
  const shared = join(root, 'shared')
  const empty = join(shared, 'empty')
  await mkdir(empty, { recursive: true })
  // The mobile fixture used a separate profile. Its resources must not be
  // substituted for the account directory after switching access methods.
  const admin = password()
  const guest = password()
  await configure(desk, 'accounts', { admin, guest })
  assert(!desk.state.settings.resources.some(item => item.name === 'media-readonly' || item.name === 'mobile-inbox'))
  // Keep this window open to manage the same links later created in Web.
  await setResource(desk, { path: shared, name: '收件箱', edit: true, download: true })
  const { settings, adminConfigured, guestEnabled } = await startSharing(desk)
  assert(adminConfigured && guestEnabled && settings.username === adminUsername)
  assert(settings.mode === 'server' && settings.access === 'accounts')
  const directory = settings.resources.find(resource => resource.path === shared)
  assert(directory?.id && directory.type === 'directory' && directory.allowDownload && directory.allowUpload)
  return { origin: desk.origin, shared, empty, dirId: directory.id, admin, guest }
}

async function login(page, username, secret, target) {
  if (username === adminUsername) await page.getByRole('tab', { name: '管理员' }).click()
  await page.locator('[autocomplete=username]').fill(username)
  await page.locator('[autocomplete=current-password]').fill(secret)
  await button(page, '登录').click()
  await page.waitForURL(url => url.pathname + url.search === target)
}

async function loginAfterRefresh(page, service) {
  const target = `/upload?dirId=${encodeURIComponent(service.dirId)}`
  await page.goto(service.origin + target)
  // Vue Router encodes the nested query; read redirect once via URLSearchParams.
  for (const refresh of [false, true]) {
    if (refresh) await page.reload()
    await page.locator('[autocomplete=username]').waitFor()
    const url = new URL(page.url())
    assert.equal(url.pathname, '/login')
    assert.equal(url.searchParams.get('redirect'), target)
  }
  await shot(page, 'login')
  await login(page, 'guest', service.guest, target)
  await button(page, '选择文件').waitFor()
  await page.reload()
  await button(page, '选择文件').waitFor()
  await page.getByRole('heading', { name: '上传', level: 1, exact: true }).waitFor()
  assert.equal(await link(page, '上传').getAttribute('href'), '/upload')
  assert.equal(page.url(), service.origin + target)
}

async function pickEmpty(page, service) {
  await page.goto(`${service.origin}/config`)
  await login(page, adminUsername, service.admin, '/config')
  await button(page, '添加共享位置').click()
  await button(page, '浏览').click()
  const dialog = page.getByRole('dialog', { name: '选择服务器上的文件夹' })
  await dialog.locator('#picker-address-input').fill(service.empty)
  const [listing] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/config/file-picker/list'),
    button(dialog, '打开').click(),
  ])
  assert(listing.ok())
  assert.deepEqual((await listing.json()).items, [])
  await dialog.getByText(/当前目录没有可显示/).waitFor()
  await shot(page, 'picker-empty')
  await button(dialog, '选择此文件夹').click()
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(await page.locator('.path-picker-line input').inputValue(), service.empty)
  await button(page.locator('.resource-form'), '取消').click()
  const discard = page.getByRole('dialog', { name: '放弃未保存的修改？' })
  await button(discard, '放弃修改').click()
  await button(page, '添加共享位置').waitFor()
}

async function checkMobileDock(page, dock) {
  const tabs = page.getByRole('navigation', { name: '主导航', exact: true })
  const layouts = []
  for (const size of [{ width: 320, height: 568 }, { width: 844, height: 390 }]) {
    await page.setViewportSize(size)
    assert.equal(await tabs.count(), 1)
    assert.equal(await tabs.getByRole('link').count(), 3)
    const bounds = await tabs.evaluate(nav => {
      const main = document.getElementById('main-content').getBoundingClientRect()
      const dock = document.querySelector('.transfer-dock').getBoundingClientRect()
      const bar = nav.getBoundingClientRect()
      const links = [...nav.querySelectorAll('a')].map(link => {
        const rect = link.getBoundingClientRect()
        return rect.width >= 44 && rect.height >= 44 && rect.left >= 0 && rect.right <= innerWidth + 1 &&
          link.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))
      })
      const peek = document.querySelector('.dock-peek')
      const disclosure = peek.querySelector('.dock-disclosure').getBoundingClientRect()
      const opener = peek.querySelector('.dock-open')
      const stop = peek.querySelector('.dock-cancel')
      const hit = (button, r) => button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
      const operable = [opener, stop].every(button => {
        const r = button.getBoundingClientRect()
        return r.width >= 44 && r.height >= 44 && r.left >= 0 && r.right <= innerWidth + 1 && hit(button, r)
      })
      const canExpand = disclosure.width > 0 && disclosure.height > 0 && hit(opener, disclosure)
      return { links, operable, canExpand, mainHeight: main.height, overlap: Math.max(main.bottom - dock.top, dock.bottom - bar.top, bar.bottom - innerHeight) }
    })
    assert(bounds.links.every(Boolean) && bounds.mainHeight > 0 && bounds.overlap <= 1)
    assert(bounds.operable && bounds.canExpand)
    layouts.push({ ...size, ...bounds })
    await shot(page, 'mobile-dock', { fullPage: false })
  }
  await page.setViewportSize({ width: 320, height: 568 })
  await tap(button(dock, '查看上传进度'))
  const sheet = dialog(page, '上传进度')
  for (const item of batch) await text(sheet, item.name).waitFor()
  await shot(page, 'mobile-dock-detail', { fullPage: false })
  await tap(button(sheet, '停止本轮上传'))
  const warning = dialog(page, '停止本轮上传？')
  await text(warning, batch[0].name).waitFor()
  await tap(button(warning, '继续上传'))
  await tap(button(sheet, '收起'))
  await sheet.waitFor({ state: 'hidden' })
  await page.setViewportSize(phone)
  return layouts
}

async function uploadAcrossNavigation(page, service) {
  await page.locator('input[type=file]').setInputFiles(batch)
  await text(page, 'empty.txt').waitFor()
  await shot(page, 'upload-batch')

  // Hold the real requests until navigation. No canned responses or large files:
  // the first upload must survive unmount, and the second must still start.
  const endpoint = `${service.origin}/api/files/upload-raw-by-lease`
  const gates = batch.map(() => Promise.withResolvers())
  let intercepted = 0
  await page.route(endpoint, async route => {
    await gates[intercepted++].promise
    await route.continue().catch(() => {}) // Both responses are required below.
  }, { times: batch.length })
  async function release(index) {
    const response = page.waitForResponse(endpoint)
    gates[index].resolve()
    const result = await response
    assert(result.ok())
    assert.equal(await result.finished(), null)
  }
  try {
    await Promise.all([page.waitForRequest(endpoint), button(page, '开始上传').click()])
    await link(page, '查看文件').click()
    await page.getByRole('heading', { name: '文件', exact: true }).waitFor()
    const destination = new URL(page.url())
    assert.equal(destination.pathname, '/files')
    assert.equal(destination.searchParams.get('dirId'), service.dirId)
    const dock = page.getByRole('complementary', { name: '上传任务' })
    const cancel = button(dock, '停止本轮上传')
    await cancel.waitFor()
    assert.equal(await cancel.innerText(), '停止本轮')
    await text(dock, '已上传 0 / 2').waitFor()
    await text(dock, batch[0].name).waitFor()
    assert.equal(await cancel.getAttribute('aria-description'), batch[0].name)
    const bar = dock.getByRole('progressbar', { name: '总上传进度' })
    await text(dock, '总进度').waitFor()
    assert.deepEqual((await dock.innerText()).match(/\d+%/g), [`${await bar.getAttribute('aria-valuenow')}%`])
    await shot(page, 'tasks-active')
    report.at(-1).mobileDock = await checkMobileDock(page, dock)
    // Hold a native pointer press across the queue transition. Releasing at
    // the same location must not turn it into a click on the second upload.
    await cancel.scrollIntoViewIfNeeded()
    const box = await cancel.boundingBox()
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    await page.mouse.move(point.x, point.y)
    await page.mouse.down()
    try {
      assert(await cancel.evaluate(node => node.matches(':active')))
      await Promise.all([page.waitForRequest(endpoint), release(0)])
      await text(dock, batch[1].name).waitFor()
      assert.equal(await cancel.getAttribute('aria-description'), batch[1].name)
      assert(await cancel.evaluate((node, p) => node.contains(document.elementFromPoint(p.x, p.y)), point))
    } finally {
      await page.mouse.up()
    }
    assert.equal(await page.getByRole('dialog').count(), 0)
    await tap(cancel)
    const warning = dialog(page, '停止本轮上传？')
    await text(warning, batch[1].name).waitFor()
    await release(1)
    await warning.waitFor({ state: 'hidden' })
    assert.equal(intercepted, batch.length)
    await text(dock, '已上传 2 / 2').waitFor()
    assert.equal(await cancel.count(), 0)
    assert.equal(await text(dock, batch[0].name).count(), 0)
    await tap(button(dock, '查看上传记录'))
    const receipt = dialog(page, '上传记录')
    for (const item of batch) await text(receipt, item.name).waitFor()
    assert.equal(await receipt.locator('li[data-status=success]').count(), batch.length)
    await tap(button(receipt, '收起'))
    await button(dock, '关闭上传浮窗').click()
  } finally {
    for (const gate of gates) gate.resolve()
  }
  for (const item of batch) assert.deepEqual(await readFile(join(service.shared, item.name)), item.buffer)
  report.at(-1).cancelAcrossFiles = { requests: intercepted, matchedFiles: batch.length }
  await page.reload()
  for (const item of batch) await text(page.locator('#files-list-table'), item.name).waitFor()
  await shot(page, 'files')
  await page.setViewportSize({ width: 320, height: 720 })
  await shot(page, 'files')
  assert(await page.locator('#files-list-table button:visible').evaluateAll(buttons => buttons.length > 0 && buttons.every(button => {
    const { left, right } = button.getBoundingClientRect()
    const row = button.closest('tr').getBoundingClientRect()
    return left >= Math.max(0, row.left) - 1 && right <= Math.min(innerWidth, row.right) + 1
  })))
  await page.setViewportSize(phone)
}

async function accountSession(page, origin) {
  const response = await page.request.get(`${origin}/api/auth/me`)
  assert(response.ok())
  const user = await response.json()
  assert(user.authenticated && user.sessionBinding)
  const headers = { Origin: origin, 'Content-Type': 'application/json', 'X-Session-Binding': user.sessionBinding }
  return { user, headers }
}

async function checkManagedGuest(page, service) {
  await page.goto(`${service.origin}/account`)
  const message = '访客密码由管理员设置。'
  await text(page, message).waitFor()
  assert.equal(await page.locator('input[type=password]').count(), 0)
  const { user, headers } = await accountSession(page, service.origin)
  assert(user.hostGuest === true && user.username === 'guest' && user.userId > 0)
  const denied = await page.request.post(`${service.origin}/api/auth/change-password`, {
    headers, data: { currentPassword: service.guest, newPassword: password() },
  })
  assert.equal(denied.status(), 403)
  assert.equal((await denied.json()).error, message)
  await page.close()
  return user.userId
}

async function changePassword(browser, admin, service, guestId) {
  const { headers } = await accountSession(admin, service.origin)
  const users = `${service.origin}/api/admin/users`
  const list = await admin.request.get(users, { headers })
  assert(list.ok())
  assert.equal((await list.json()).hostGuestId, guestId)
  const username = 'personal-e2e'
  const current = password()
  const created = await admin.request.post(users, {
    headers, data: { username, password: current, status: 'active' },
  })
  assert.equal(created.status(), 201)
  const page = await newPage(browser, phone, 'dark')
  await page.goto(`${service.origin}/account`)
  await login(page, username, current, '/account')
  const replacement = password()
  await page.locator('[autocomplete=current-password]').fill(current)
  const inputs = page.locator('[autocomplete=new-password]')
  await inputs.first().fill(replacement)
  await inputs.last().fill(replacement)
  await button(page, '修改密码并退出').click()
  await page.waitForURL(url => url.pathname === '/login' && url.searchParams.get('passwordChanged') === '1')
  await page.getByText(/密码已修改|密码修改成功/).waitFor()
  await shot(page, 'password-changed')
  await login(page, username, replacement, '/files')
  await page.close()
  return { username, secret: replacement }
}

// Use the two personal accounts created through different management surfaces.
// Both phones keep their original sessions through the change of membership.
async function accountScope(browser, admin, { origin, dirId }, root, first, second) {
  const folder = join(root, 'account-library')
  const name = '小组资料'
  const item = file('reading.txt', 'Shared with one person at a time.\n')
  await mkdir(folder)
  await writeFile(join(folder, item.name), item.buffer)
  await admin.goto(`${origin}/config`)
  await button(admin, '添加共享位置').click()
  const form = admin.locator('.resource-form')
  await form.getByRole('textbox', { name: /显示名称/ }).fill(name)
  await form.locator('.path-picker-line input').fill(folder)
  assert(!await form.locator('details').evaluate(el => el.open))
  const selection = form.getByRole('group', { name: '访问范围', exact: true })
  await selection.getByRole('radio', { name: '指定账号', exact: true }).check()
  await selection.getByText(/管理员也在访问范围内/).waitFor()
  const people = selection.getByRole('group', { name: '可选账号' })
  const member = account => people.getByRole('checkbox', { name: account.username, exact: true })
  await member(first).check()
  assert.equal(await people.getByRole('checkbox', { name: 'guest', exact: true }).count(), 0)
  const download = form.getByRole('checkbox', { name: '允许浏览和下载', exact: true })
  const upload = form.getByRole('checkbox', { name: '允许上传', exact: true })
  await upload.check()
  await download.uncheck()
  const hint = form.locator('#resource-upload-only-hint')
  await checkUploadOnlyHint(hint)
  // Capture the actual checked options and their explanation together, not
  // the path field or the later download-only state saved for account access.
  await form.locator('.permission-fieldset').screenshot({ path: join(output, 'web-upload-only.png'), animations: 'disabled' })
  await download.check()
  await upload.uncheck()
  await hint.waitFor({ state: 'detached' })
  await shot(admin, 'web-account-selection')
  const endpoint = `${origin}/api/config/resources`
  const [created] = await Promise.all([admin.waitForResponse(endpoint), button(form, '添加').click()])
  assert(created.ok() && !created.request().postDataJSON().id)
  const entry = await created.json()
  assert(entry.id && entry.accountAccess.mode === 'selected' && entry.accountAccess.members.length === 1)
  const row = admin.locator('.resource-card').filter({ has: text(admin, name) })
  await text(row, '指定账号（1）和管理员').waitFor()

  const phones = [await newPage(browser, phone), await newPage(browser, phone)]
  const sessions = []
  const homeDocuments = []
  const visits = report.at(-1).accountVisits = []
  async function visibleTo(index, allowed) {
    const page = phones[index]
    const visit = { phone: index + 1, allowed, phase: 'locations', responses: [] }
    visits.push(visit)
    // Never include a URL, a lease, a resource path or an account identifier.
    const endpoints = new Map([
      ['/api/dirs', 'locations'], ['/api/files/list', 'list'],
      ['/api/files/download-lease', 'issue'], ['/api/files/download-by-lease', 'download'],
    ])
    const record = response => {
      const endpoint = endpoints.get(new URL(response.url()).pathname)
      if (endpoint) visit.responses.push({ endpoint, method: response.request().method(), status: response.status() })
    }
    page.on('response', record)
    try {
      await checkVisible(page, index, allowed, visit)
    } finally {
      page.off('response', record)
    }
  }
  async function checkVisible(page, index, allowed, visit) {
    const home = homeDocuments[index]
    const refresh = index === 0 ? '刷新共享位置' : '刷新文件列表'
    const [response] = await Promise.all([
      page.waitForResponse(`${origin}/api/dirs`),
      home ? tap(button(page, refresh)) : page.goto(`${origin}/files`),
    ])
    assert(response.ok() && await response.request().headerValue('X-Session-Binding') === sessions[index])
    const dirs = await response.json()
    assert(dirs.some(dir => dir.id === dirId) && dirs.every(dir => !dir.root && !dir.accountAccess))
    const location = dirs.find(dir => dir.id === entry.id)
    visit.listed = !!location
    assert.equal(visit.listed, allowed)
    const open = button(page, `打开 ${name}`)
    if (home) {
      // The old reader must lose the visible row. The new reader starts in
      // their only folder and needs a way out without reloading the website.
      await open.waitFor({ state: allowed ? 'visible' : 'detached' })
      await page.locator('.file-collection').waitFor()
      assert.equal(page.url(), `${origin}/files`)
      assert(await home.evaluate(previous => previous === document))
      visit.refreshedInPlace = true
      await shot(page, allowed ? 'account-location-added' : 'account-location-removed', { fullPage: false })
    }
    if (!allowed) {
      await text(page.locator('.file-target'), '收件箱').waitFor()
      assert.equal(await open.count(), 0)
      visit.phase = 'hidden'
      return
    }
    visit.phase = 'open'
    const [listing] = await Promise.all([page.waitForResponse(`${origin}/api/files/list?*`), tap(open)])
    visit.listTargetMatched = new URL(listing.url()).searchParams.get('dirId') === entry.id
    assert(visit.listTargetMatched && listing.ok() && await listing.request().headerValue('X-Session-Binding') === sessions[index])
    assert((await listing.json()).entries.some(row => row.name === item.name))
    visit.phase = 'tap'
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.waitForResponse(`${origin}/api/files/download-lease`).then(async issued => {
        const body = issued.request().postDataJSON()
        visit.issueTargetMatched = body.dirId === entry.id && body.path === item.name &&
          !!location.resourceVersion && body.resourceVersion === location.resourceVersion
        assert(visit.issueTargetMatched && issued.ok() && await issued.request().headerValue('X-Session-Binding') === sessions[index])
        visit.phase = 'download'
      }),
      tap(button(page, `下载 ${item.name}`)).then(() => { if (visit.phase === 'tap') visit.phase = 'issue' }),
    ])
    visit.phase = 'bytes'
    assert.deepEqual(await readFile(await download.path()), item.buffer)
    visit.phase = 'matched'
  }
  try {
    for (const [index, account] of [first, second].entries()) {
      const page = phones[index]
      await page.goto(`${origin}/account`)
      await login(page, account.username, account.secret, '/account')
      sessions.push((await accountSession(page, origin)).user.sessionBinding)
      await visibleTo(index, index === 0)
      if (index === 0) {
        await tap(button(page, '返回上级'))
        await button(page, `打开 ${name}`).waitFor()
      } else {
        await page.getByRole('table', { name: '文件列表', exact: true }).waitFor()
        assert.equal(await button(page, '返回上级').count(), 0)
      }
      assert.equal(page.url(), `${origin}/files`)
      homeDocuments.push(await page.evaluateHandle(() => document))
    }
    await button(row, '编辑').click()
    await button(selection, `移除 ${first.username}`).click()
    await member(second).check()
    await button(form, '保存修改').click()
    const warning = dialog(admin, `修改共享位置“${name}”？`)
    await warning.getByText(/已有的分享链接和传输授权将失效/).waitFor()
    await warning.getByText(/访问范围：指定账号（1）和管理员/).waitFor()
    const [changed] = await Promise.all([admin.waitForResponse(`${endpoint}/${entry.id}`), button(warning, '确认保存').click()])
    assert(changed.ok() && changed.request().method() === 'PUT')
    await form.waitFor({ state: 'hidden' })
    await visibleTo(0, false)
    await visibleTo(1, true)
    // The administrator is not a third member of the personal account list.
    // Check the actual scope described by the picker, including the link limit.
    const { user } = await accountSession(admin, origin)
    assert.equal(user.role, 'admin')
    await admin.goto(`${origin}/files?dirId=${encodeURIComponent(entry.id)}`)
    const table = admin.locator('#files-list-table')
    const read = button(table, `下载 ${item.name}`)
    await read.waitFor()
    assert.equal(await button(table, '分享').count(), 0)
    const [lease, downloaded] = await Promise.all([
      admin.waitForResponse(`${origin}/api/files/download-lease`), admin.waitForEvent('download'), read.click(),
    ])
    const target = lease.request().postDataJSON()
    assert(lease.ok() && target.dirId === entry.id && target.path === item.name)
    assert.equal(await lease.request().headerValue('X-Session-Binding'), user.sessionBinding)
    assert.deepEqual(await readFile(await downloaded.path()), item.buffer)
    report.at(-1).selection = {
      generatedId: true, accounts: 2, matchedDownloads: 2, membershipSwapped: true,
      adminMatchedBytes: item.buffer.length, adminShareActionHidden: true,
    }
  } finally {
    for (const page of phones) await page.close()
  }
}

async function sendPublicFile(page, directory, item) {
  await page.locator('.share-card input[type=file]').setInputFiles(item)
  await button(page, '开始上传').click()
  await page.locator('[data-status=success]').waitFor()
  await page.getByRole('heading', { name: '上传完成' }).waitFor()
  assert.deepEqual(await readFile(join(directory, item.name)), item.buffer)
}

// Commit on the real server, then withhold the reply. Neither UI may retry the POST.
async function withMissingShareReply(admin, service, check) {
  const endpoint = `${service.origin}/api/tokens`
  let posts = 0, committed = false
  const loseReply = async route => {
    if (route.request().method() !== 'POST') return route.continue()
    if (++posts === 1) {
      const response = await route.fetch({ maxRedirects: 0, maxRetries: 0 }).catch(() => null)
      committed = response?.ok() && !!(await response.json().catch(() => null))?.id
      await response?.dispose()
    }
    await route.abort('failed')
  }
  await admin.route(endpoint, loseReply)
  try {
    await check()
    assert(committed)
    assert.equal(posts, 1)
  } finally {
    await admin.unroute(endpoint, loseReply)
  }
}

async function missingShareReply(admin, service) {
  const name = 'receipt-check.txt'
  await writeFile(join(service.shared, name), 'Isolated share fixture')
  await admin.goto(`${service.origin}/files?dirId=${encodeURIComponent(service.dirId)}`)
  await button(admin.locator('tr').filter({ hasText: name }), '分享').click()
  const panel = admin.locator('.file-share-panel')
  await panel.locator('select').selectOption(service.origin)
  await withMissingShareReply(admin, service, async () => {
    await panel.locator('button[type=submit]').click()
    await panel.getByRole('alert').filter({ hasText: /无法确认.*receipt-check\.txt/ }).waitFor()
    assert.equal(await panel.locator('input[readonly]').count(), 0)
    const [records] = await Promise.all([
      admin.context().waitForEvent('page'), link(panel, '查看分享记录').click(),
    ])
    try {
      await records.waitForURL(`${service.origin}/tokens`)
      const matches = records.locator('.tokens-table tbody tr').filter({ hasText: name })
      await text(matches, '可用').waitFor({ timeout: 12_000 })
      assert.equal(await matches.count(), 1)
      assert.equal(await records.evaluate(() => window.opener === null), true)
      assert(await panel.isVisible())
    } finally {
      await records.close()
    }
  })
}

async function revokeFromDesk(desk, admin, otherName, otherId) {
  const name = 'receipt-check.txt'
  const webRow = admin.locator('.tokens-table tbody tr').filter({ hasText: name })
  await text(webRow, '可用').waitFor()
  const id = await webLinkNumber(webRow)
  assert.notEqual(id, otherId)
  const { page, api } = desk
  await page.bringToFront()
  await button(page, '链接').click()
  const records = dialog(page, '链接')
  const target = records.locator(`#hd-link-${id}`)
  const other = records.locator(`#hd-link-${otherId}`)
  await text(target, name).waitFor()
  await text(other, otherName).waitFor()
  await text(target, `收件箱 · 下载 #${id}`).waitFor()
  const revoke = button(records.locator('li').filter({ has: page.locator(`#hd-link-${id}`) }), '撤销链接')
  assert.equal(await revoke.getAttribute('aria-describedby'), `hd-link-${id}`)
  await revoke.click()
  const confirm = dialog(page, '撤销链接？')
  const summary = confirm.locator('#hd-confirm-target')
  await text(summary, `收件箱 · 下载 #${id}`).waitFor()
  await text(summary, name).waitFor()
  const submit = button(confirm, '确认撤销')
  assert.equal(await submit.getAttribute('aria-describedby'), 'hd-confirm-target')
  await confirm.screenshot({ path: join(output, 'desk-revoke-target.png'), animations: 'disabled' })
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url().startsWith(`${api}/revoke?`) && r.request().method() === 'POST'), submit.click(),
  ])
  assert(response.ok() && response.request().postDataJSON().id === id)
  await confirm.waitFor({ state: 'hidden' })
  await target.getByText(/^已撤销/).waitFor()
  await other.getByText(/^有效/).waitFor()
  const [list] = await Promise.all([
    admin.waitForResponse(r => new URL(r.url()).pathname === '/api/tokens' && r.request().method() === 'GET'),
    admin.reload(),
  ])
  assert(list.ok())
  await text(webRow, '已撤销').waitFor()
  assert.equal(await webLinkNumber(webRow), id)
  report.at(-1).deskRevoke = { relativePathMatched: true, recordNumberMatched: true, revokedOnWeb: true }
}

async function webLinkNumber(row) {
  const match = (await row.locator('[id^=token-target-]').innerText()).match(/收件箱 · #(\d+)/)
  assert(match && Number.isSafeInteger(Number(match[1])) && Number(match[1]) > 0)
  return Number(match[1])
}

async function shareReceipt(browser, admin, service, desk) {
  // Create both through the UI so we can actually download from the other
  // address after revocation, not just trust that the list still says valid.
  const name = 'receipt-pair.txt'
  const bytes = Buffer.from('Two links to the same file')
  await writeFile(join(service.shared, name), bytes, { flag: 'wx' })
  const query = new URLSearchParams({ type: 'download', dirId: service.dirId, path: name })
  await admin.goto(`${service.origin}/tokens?${query}`)
  const rows = admin.locator('.tokens-table tbody tr').filter({ hasText: name })
  const created = admin.locator('.created-link')
  const linkInput = created.getByLabel('分享链接', { exact: true })
  await button(admin, '生成链接').click()
  await text(rows, '可用').waitFor()
  assert.equal(await rows.count(), 1)
  const otherId = await webLinkNumber(rows)
  const other = new URL(await linkInput.inputValue())
  assert(other.origin === service.origin && /^\/share\/[^/]+$/.test(other.pathname))
  await button(admin, '生成链接').click()
  await rows.nth(1).waitFor()
  const current = rows.filter({ hasText: '本次创建' })
  await current.waitFor()
  const currentId = await webLinkNumber(current)
  assert.notEqual(otherId, currentId)
  assert.equal(await rows.count(), 2)
  assert.equal(await admin.locator('.tokens-table tbody tr.is-receipt').count(), 1)
  const address = new URL(await linkInput.inputValue())
  assert(address.origin === service.origin && /^\/share\/[^/]+$/.test(address.pathname))
  assert(address.href !== other.href)
  await admin.locator('input[aria-describedby~="token-path-help"]').fill('note.txt')
  await text(created, `下载链接已创建：收件箱 · ${name}`).waitFor()
  await shot(admin, 'share-receipt')
  const previous = rows.filter({ hasText: '上次创建' })
  await withMissingShareReply(admin, service, async () => {
    await button(admin, '生成链接').click()
    await admin.getByRole('alert').filter({ hasText: /无法确认.*note\.txt/ }).waitFor()
    await text(admin.locator('.tokens-table tbody tr').filter({ hasText: 'note.txt' }), '可用').waitFor()
    await text(created, `上次创建的下载链接：收件箱 · ${name}`).waitFor()
    await previous.waitFor()
    assert(await previous.evaluate(row => row.classList.contains('is-receipt')))
    assert.equal(await current.count(), 0)
    assert(await button(admin, '等待核对').isDisabled())
    assert(await linkInput.inputValue() === address.href)
    await shot(admin, 'share-previous-receipt')
    // Copy in the unresolved state, before dismissing the warning. Compare in
    // memory only: an assertion error must not put the link in the run log.
    await admin.bringToFront()
    await admin.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: service.origin })
    try {
      await button(created, '复制链接').click()
      await button(created, '已复制').waitFor()
      assert(await admin.evaluate(async expected => await navigator.clipboard.readText() === expected, address.href))
    } finally {
      await admin.context().clearPermissions()
    }
    await button(admin, '已了解，返回表单').click()
  })
  const visitor = await newPage(browser, phone)
  try {
    await visitor.goto(address.href)
    await visitor.getByRole('heading', { name, exact: true }).waitFor()
    await button(visitor, '下载文件').waitFor()
    await button(previous, '撤销').click()
    const confirm = dialog(admin, '撤销此分享链接？')
    await confirm.getByText(/这是上次创建的链接/).waitFor()
    await text(confirm, `下载 · 收件箱 · ${name} · #${currentId}`).waitFor()
    await button(confirm, '确认撤销').click()
    await created.waitFor({ state: 'detached' })
    await text(rows, '已撤销').waitFor()
    assert.equal(await previous.count(), 0)
    assert.equal(await admin.locator('.tokens-table tbody tr.is-receipt').count(), 0)
    assert.equal(await text(rows, '可用').count(), 1)
    await visitor.reload()
    await text(visitor, '该分享链接已被撤销。').waitFor()
    assert.equal(await button(visitor, '下载文件').count(), 0)
    await revokeFromDesk(desk, admin, name, otherId)
    await visitor.goto(other.href)
    const [download] = await Promise.all([visitor.waitForEvent('download'), tap(button(visitor, '下载文件'))])
    assert.deepEqual(await readFile(await download.path()), bytes)
    report.at(-1).shareReceipt = { targetPreserved: true, previousAfterLostReply: true, copiedBeforeDismissal: true, revokedOnPhone: true,
      otherLinkStillListedAsValid: true, otherDownloadMatchedBytes: bytes.length }
  } finally {
    await visitor.close()
  }
}

async function oneTimeShare(browser, admin, service, kind) {
  await admin.goto(`${service.origin}/files?dirId=${encodeURIComponent(service.dirId)}`)
  const note = admin.locator('tr').filter({ hasText: 'note.txt' })
  await note.waitFor()
  if (kind === 'download') {
    await shot(admin, 'files')
    await button(note, '分享').click()
  } else {
    await button(admin.locator('.files-toolbar'), '收件链接').click()
  }
  const panel = admin.locator('.file-share-panel')
  await panel.locator('select').selectOption(service.origin)
  await panel.getByLabel(/可用次数/).fill('1')
  const localOnly = text(panel, '这个地址只能在本机打开。')
  await localOnly.waitFor()
  if (kind === 'download') await shot(admin, 'share-settings')
  await panel.locator('button[type=submit]').click()
  const share = new URL(await panel.locator('input[readonly]').inputValue())
  assert(share.origin === service.origin && /^\/share\/[^/]+$/.test(share.pathname))
  assert(await localOnly.isVisible())
  await button(panel, '关闭').click()
  await panel.waitFor({ state: 'hidden' })
  const page = await newPage(browser, phone, 'dark')
  const tokenApi = `${service.origin}/t/${share.pathname.split('/').at(-1)}`
  let leases = 0
  page.on('response', response => {
    if (response.url() === `${tokenApi}/${kind}-lease` && response.request().method() === 'POST' && response.ok()) leases++
  })
  await page.goto(share.href)
  if (kind === 'download') {
    await button(page, '下载文件').waitFor()
    await shot(page, 'public-download')
    const [download] = await Promise.all([page.waitForEvent('download'), button(page, '下载文件').click()])
    assert.deepEqual(await readFile(await download.path()), batch[0].buffer)
    await page.getByRole('status').filter({ hasText: '已发起下载' }).waitFor()
  } else {
    await sendPublicFile(page, service.shared, file('drop.txt', 'Public upload\n'))
    await shot(page, 'public-upload-complete')
  }
  const info = await page.request.get(`${tokenApi}/info`)
  assert(info.ok())
  const state = await info.json()
  assert(state.valid === false && state.reason === 'exhausted')
  await page.reload()
  await page.getByRole('heading', { name: '分享不可用', level: 1, exact: true }).waitFor()
  // A fresh exhausted /info normally omits type, so ShareView falls back to
  // alert even for uploads. Only a retained upload type renders a status.
  const role = (state.type || state.kind) === 'upload' ? 'status' : 'alert'
  await page.getByRole(role).and(text(page, '该分享链接已达到使用次数上限。')).waitFor()
  assert.equal(leases, 1)
  assert.equal(await page.locator('input[type=file]').count(), 0)
  assert.equal(await button(page, '开始上传').count(), 0)
  assert.equal(await button(page, '下载文件').count(), 0)
  await page.close()
}

async function run() {
  process.env.TMPDIR = scratch
  await mkdir(process.env.TMPDIR, { recursive: true })
  await mkdir(output, { recursive: true })
  const browser = await step('Launch Chromium', () => chromium.launch())
  try {
    // Each case owns a fresh server, storage and browser profiles. Collect the
    // other cases even if one fails; every failure still fails the job below.
    const failures = []
    for (const [name, key, check] of [
      ['Desktop: bind an authenticator and sign in by password or code on one page', 'pairedLogin', pairedLogin],
      ['Visitor: download two files from home with a delayed first response', 'homeDownloads', homeDownloads],
      ['Visitor: lazy thumbnails and read-only documents without fetching originals', 'previews', previewLibrary],
      ['Visitor: refresh an open subfolder after the host adds a file', 'folderRefresh', refreshFolder],
      ['Visitor: stop a batch before the first body reaches the host', 'stopUpload', stopUpload],
      ['Visitor: stop a batch while the host is receiving the first file', 'stopStreamingUpload', stopStreamingUpload],
      ['Visitor: reselect a destination after pausing the original inbox with a queued file', 'staleDelivery', staleDelivery],
    ]) {
      try {
        await step(name, () => withDesktop(async (control, root) => {
          const desktopPage = await newPage(browser)
          const mobile = await newPage(browser, phone)
          try {
            const desk = await connectDesk(desktopPage, control, root)
            const record = report.at(-1)
            record[key] = await check(mobile, desk, root, shot, record)
          } finally {
            await mobile.close()
            await desktopPage.close()
          }
        }))
      } catch (error) {
        failures.push(error)
      }
    }
    try {
      await step('Desktop: restrict an imported copy before sharing and correct its audience while paused', () =>
        withDesktop(async (control, root, restart) => {
          const page = await newPage(browser)
          try {
            await privateCopy(browser, await connectDesk(page, control, root), root, restart)
          } finally {
            if (!page.isClosed()) await page.close()
          }
        }))
    } catch (error) {
      failures.push(error)
    }
    await step('Offline QR fixture: keyboard, motion and theme', () => qrPreview(browser))
    for (const [name, stopFault] of [
      ['Desktop: retry a lost stop command while draining a real upload', 'request'],
      ['Desktop: recover after losing the reply to an accepted immediate stop', 'reply'],
      ['Desktop: recover exit intent after disconnecting during an accepted quit', 'quit'],
    ]) {
      try {
        await step(name, () => withDesktop(async (control, root, _restart, waitForExit) => {
          const page = await newPage(browser)
          try {
            const desk = await connectDesk(page, control, root)
            await configure(desk, 'open')
            await startSharing(desk)
            const previous = join(desk.inbox, 'previous.txt')
            const bytes = Buffer.from('Previous delivery\n先前已收件\n')
            await writeFile(previous, bytes, { flag: 'wx' })
            const path = await inboxLink(page, desk.origin, '收件箱')
            await cancelInboxTransfer(page, desk.origin, path, desk.inbox, { stopFault, waitForExit })
            assert.deepEqual(await readFile(previous), bytes)
            const result = stopFault === 'quit' ? report.at(-1).quitReadback : report.at(-1).stopEscalation
            result.previousMatchedBytes = bytes.length
          } finally {
            await page.close()
          }
        }))
      } catch (error) {
        failures.push(error)
      }
    }
    await withDesktop(async (control, root) => {
      const desk = await step('Desktop: start passwordless loopback sharing without issuing a link', () => startOpen(browser, control, root))
      const visitor = await newPage(browser, phone)
      const delivered = await step('Visitor: private inbox, forced colors, 200% pinch (partial viewport only) and mobile upload', () => openInbox(visitor, desk, shot))
      await step('Desktop: confirm the delivered filename and inbox location', () => confirmDelivery(desk, delivered))
      await step('Desktop: inbox link, public upload and operator cancellation', () => quickInbox(browser, desk))
      await step('Visitor: enforce access password, invalidate old session and retry', async () => {
        await configure(desk, 'password')
        await passwordInbox(visitor, desk.origin, { shot })
      })
      await step('Visitor: rotate the access password and reject the previous session and password', async () => {
        await configure(desk, 'password', { visitorPassword: replacementPassword })
        await passwordInbox(visitor, desk.origin, { current: replacementPassword, rejected: accessPassword })
        await visitor.close()
      })
      const target = await step('Desktop: keep the selected inbox after saving mixed resources', () => checkQuickTarget(browser, root, desk))
      await step('Desktop: cancel an active upload while quit is draining', () =>
        cancelInboxTransfer(desk.page, desk.origin, target.path, target.destination, { quitting: true }))
      await desk.page.close()
    })
    await withDesktop(async (control, root) => {
      const desk = await step('Mobile: touch previews, read-only library and upload-only target', async () => {
        const desk = await connectDesk(await newPage(browser), control, root)
        const mobile = await newPage(browser, phone, 'dark')
        try {
          await mobileWorkspace(mobile, desk, root, shot)
        } finally {
          await mobile.close()
        }
        return desk
      })
      await step('Desktop: import a copy and download it as a password-authorized visitor', () => importedDownload(browser, desk))
      const local = await step('Desktop: local-only administration, selected inbox and renamed upload receipt', () => localAccount(browser, desk))
      const service = await step('Desktop: configure and start account access through the UI', () => startService(desk, root))
      const admin = await newPage(browser)
      await step('Administrator: browse and select an empty directory', () => pickEmpty(admin, service))
      const guest = await newPage(browser, phone, 'dark')
      await step('Guest: refresh login, return to upload and refresh again', () => loginAfterRefresh(guest, service))
      await step('Guest: navigate during small and zero-byte uploads', () => uploadAcrossNavigation(guest, service))
      await step('Guest: retry a lost lease in forced colors and observe upload progress', async () => {
        report.at(-1).upload = await observeUpload(guest, service, shot)
      })
      const guestId = await step('Managed guest: no password form and API rejects changes', () => checkManagedGuest(guest, service))
      const personal = await step('Personal account: password change notice and new login', () => changePassword(browser, admin, service, guestId))
      await step('Anonymous: use a single-use download', () => oneTimeShare(browser, admin, service, 'download'))
      await step('Anonymous: use a single-use upload', () => oneTimeShare(browser, admin, service, 'upload'))
      await step('Administrator: check records after losing a committed share response', () => missingShareReply(admin, service))
      await step('Administrator: identify and revoke distinct links on Web and desktop', () => shareReceipt(browser, admin, service, desk))
      await desk.page.close()
      await step('Administrator: render and page a thousand-file directory', () =>
        observeDirectory(admin, service, shot, report.at(-1)))
      await step('Administrator: add a path without an ID and change access between two signed-in phones', () =>
        accountScope(browser, admin, service, root, local, personal))
      await admin.close()
    })
    await step('Desktop: drop a file, confirm import and download the copy after removing the source', () =>
      withDesktop(async (control, root) => {
        const page = await newPage(browser)
        try {
          const desk = await connectDesk(page, control, root)
          await importedDownload(browser, desk, { dropRoot: root })
        } finally {
          await page.close()
        }
      }))
    await step('Visitor: opt-in chat, two-way messages without IPs and restart cleanup', () =>
      withDesktop((control, root) => visitorMessages(browser, control, root)))
    await step('Desktop: touch target sizes, label edges and reduced motion', () =>
      withDesktop((control, root) => touchDesk(browser, control, root)))
    if (failures.length) throw new AggregateError(failures)
  } finally {
    await browser.close()
  }
}

run().catch(async error => {
  if (report.at(-1)?.status !== 'failed' && !(error instanceof AggregateError && report.some(step => step.status === 'failed'))) {
    report.push({ name: 'Fixture setup or teardown', status: 'failed', ...failureInfo(error) })
    await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2)).catch(() => {})
  }
  console.error('Browser regression failed. See the sanitized report and screenshots.')
  process.exitCode = 1
})
