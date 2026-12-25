import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'
import { freePort, password, withDesktop } from './desktop.mjs'

const output = 'artifacts'
const report = []
const phone = { width: 390, height: 844 }
const desktop = { width: 1440, height: 900 }
const adminUsername = 'e2e-admin'
const button = (page, name) => page.getByRole('button', { name, exact: true })
const link = (page, name) => page.getByRole('link', { name, exact: true })
const text = (page, value) => page.getByText(value, { exact: true })
const file = (name, contents) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(contents) })
const batch = [file('note.txt', 'Hello, 文件传输台!\n'), file('empty.txt', '')]

// Playwright errors, traces and page URLs may contain passwords, keys or leases.
// Export only fixed checkpoint names, source positions and numeric diagnostics.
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
    record.location = error.stack?.match(/(?:browser|desktop)\.mjs:\d+:\d+/g)
    record.timeout = error.name === 'TimeoutError'
    throw error
  } finally {
    await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2))
  }
}

async function newPage(browser, viewport = desktop, colorScheme = 'light') {
  // A fresh profile per role; public shares must work without an account cookie.
  const page = await browser.newPage({
    viewport, isMobile: viewport === phone, hasTouch: viewport === phone,
    locale: 'zh-CN', reducedMotion: 'reduce', colorScheme,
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

async function shot(page, name) {
  await page.evaluate(() => document.fonts.ready)
  const { width, height } = page.viewportSize()
  const scheme = await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
  await page.locator(`html[data-theme=${scheme}]`).waitFor({ state: 'attached' })
  const mask = [page.locator('input[type=password], [autocomplete*=password], input[readonly], .qr, [id*=qr i], [class*=qr i], canvas')]
  if (name !== 'control-qr-fixture') mask.push(page.locator('.hd-code img'))
  await page.screenshot({
    path: join(output, `${name}-${width}x${height}-${scheme}.png`), fullPage: true,
    animations: 'disabled', caret: 'hide', mask,
  })
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
}

async function quickInbox(browser, control) {
  const page = await newPage(browser)
  const [state] = await Promise.all([
    page.waitForResponse(`${control.origin}/control/api/state`),
    page.goto(control.href),
  ])
  assert(state.ok())
  const initial = await state.json()
  assert(initial.settings.mode === 'quick' && !initial.running)
  await button(page, '开始共享').waitFor()
  assert.equal(new URL(page.url()).hash, '')
  await shot(page, 'control')
  await page.setViewportSize({ width: 768, height: 1024 })
  await page.emulateMedia({ colorScheme: 'dark' })
  await shot(page, 'control')

  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  await button(page, '服务设置').click()
  const settings = page.getByRole('dialog', { name: '快速共享设置' })
  await settings.getByLabel('监听 IP').fill('127.0.0.1')
  await settings.getByRole('spinbutton').fill(String(port))
  await button(settings, '保存设置').click()
  await settings.waitFor({ state: 'hidden' })
  await button(page, '开始共享').click()
  await text(page, origin).waitFor()
  await page.getByRole('heading', { name: '仅本机可访问' }).waitFor()
  const [response] = await Promise.all([
    page.waitForResponse(`${control.origin}/control/api/link`),
    button(page, '生成收件链接').click(),
  ])
  assert(response.ok())
  const { path } = await response.json()
  assert(/^\/share\/[\w.~-]+$/.test(path))
  await button(page, '复制链接').waitFor()
  assert.equal(await page.locator('.hd-code').count(), 0)
  await shot(page, 'quick-local')
  const visitor = await newPage(browser, phone)
  await visitor.goto(origin + path)
  await sendPublicFile(visitor, initial.inbox, file('inbox.txt', 'Quick inbox\n'))
  await visitor.close()
  await cancelInboxTransfer(page, origin, path, initial.inbox)
  return { page, origin, inbox: initial.inbox }
}

async function checkQuickTarget(browser, root, { page, origin, inbox }) {
  await button(page.getByRole('dialog', { name: '正在传输' }), '关闭').click()
  await page.getByRole('button', { name: /正在传输\s*0$/ }).waitFor()
  await button(page, '停止共享').click()
  await button(page, '开始共享').waitFor()

  const sample = file('sample-A.txt', 'Synthetic download fixture\n')
  const source = join(root, 'source')
  const destination = join(root, 'inbox-D')
  await mkdir(source)
  await mkdir(destination)
  await writeFile(join(source, sample.name), sample.buffer)
  const before = await readdir(inbox)
  const selected = page.locator('.hd-items [aria-pressed=true] strong')

  // Both new resources lack IDs until saved. The backend may regroup directories
  // ahead of files; the selected target must follow D, not its former row index.
  for (const [kind, label, path, name] of [
    ['单文件', '文件路径', join(source, sample.name), sample.name],
    ['目录', '目录路径', destination, 'inbox-D'],
  ]) {
    await button(page, '添加共享内容').click()
    const dialog = page.getByRole('dialog', { name: '添加共享内容' })
    await button(dialog, kind).click()
    // Do not reinterpret the whitespace suffix as the existing file or folder.
    await dialog.getByLabel(label).fill(`${path} `)
    await dialog.getByRole('alert').waitFor()
    assert(await button(dialog, '添加').isDisabled())
    await dialog.getByLabel(label).fill(path)
    await button(dialog, '添加').click()
    await dialog.waitFor({ state: 'hidden' })
    assert.equal(await selected.textContent(), name)
  }
  assert.deepEqual(await page.locator('.hd-items strong').allTextContents(), ['收件箱', sample.name, 'inbox-D'])
  await button(page, '保存并启动').click()
  await text(page, origin).waitFor()
  assert.equal(await selected.textContent(), 'inbox-D')
  const [response] = await Promise.all([
    page.waitForResponse(new URL('/control/api/link', page.url()).href),
    button(page, '生成收件链接').click(),
  ])
  assert(response.ok())
  const { path } = await response.json()
  assert(/^\/share\/[\w.~-]+$/.test(path))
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

async function cancelInboxTransfer(page, origin, path, inbox, { quitting = false } = {}) {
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
  // file, but cannot finish before the operator clicks both cancel buttons.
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
    await page.getByRole('button', { name: /正在传输/ }).click()
    const panel = page.getByRole('dialog')
    const transfer = panel.getByRole('listitem').filter({ has: text(page, fileName) })
    const progress = transfer.locator('progress[value]:not([value="0"])')
    await progress.waitFor()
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
        button(panel, '退出程序').click(),
      ])
      assert.equal(quit.method(), 'POST')
      // The quit flow must reopen the live transfer list without another click.
      await text(panel, '传输结束后将退出。关闭列表不会中断传输。').waitFor()
      await progress.waitFor()
    } else {
      await shot(page, 'control-transfer-active')
    }
    await button(transfer, '取消传输').click()
    const cancelUrl = new URL('/control/api/cancel', page.url()).href
    assert(!upload.destroyed && !quitSettled)
    const [pendingAtCancel, response] = await Promise.all([
      page.waitForRequest(cancelUrl).then(req => req.method() === 'POST' && !quitSettled),
      page.waitForResponse(cancelUrl),
      button(transfer, '确认取消').click(),
    ])
    assert(pendingAtCancel)
    assert(response.ok())
    if (!quitting) await text(panel, '当前没有传输任务').waitFor()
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
  const page = await browser.newPage({
    viewport: desktop, locale: 'zh-CN', colorScheme: 'light', reducedMotion: 'no-preference',
    serviceWorkers: 'block', offline: true, recordVideo: { dir: process.env.TMPDIR, size: desktop },
  })
  monitor(page)
  const video = page.video()
  try {
    await exerciseQr(page)
  } finally {
    await page.close()
    await video.saveAs(join(output, 'control-qr-fixture.webm'))
    await video.delete()
  }
}

async function tabTo(page, target) {
  await target.waitFor()
  for (let n = 0; n < 24; n++) {
    await page.keyboard.press('Tab')
    if (await target.evaluate(el => el.matches(':focus-visible'))) return
  }
  assert.fail('Control was not reachable by keyboard')
}

async function exerciseQr(page) {
  const origin = 'http://192.0.2.9:17878'
  const ip = '192.0.2.10'
  const settings = {
    mode: 'quick', host: '192.0.2.9', port: 17878,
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
      case 'system': json = { platform: 'linux', autostartSupported: false }; break
      case 'state':
        json = { settings, running, active: 0, interfaces: ['192.0.2.9', ip], addresses: running ? [`http://${ip}:17878`] : [] }
        break
      case 'save': settings.host = request.postDataJSON().host; break
      case 'start': running = settings.host === ip; break
      case 'link':
        if (!running || request.postDataJSON().kind !== 'upload') return route.abort()
        assert.deepEqual(request.postDataJSON(), { id: 'inbox', kind: 'upload', expected: settings.resources[0] })
        links++
        json = { path: '/share/preview-only' }
        break
      default: return route.abort()
    }
    await route.fulfill({ json })
  })
  await page.goto(`${origin}/control#key=preview-only`)
  assert(await page.evaluate(() => matchMedia('(prefers-reduced-motion: no-preference)').matches))
  const binding = page.getByLabel('监听 IP')
  await binding.waitFor()
  // Give the opening animation and each keyboard action time on screen in the clip.
  await page.waitForTimeout(1400)
  await tabTo(page, binding)
  await page.keyboard.press('ArrowDown')
  assert.equal(await binding.inputValue(), ip)
  await tabTo(page, button(page, '保存并启动'))
  await page.waitForTimeout(550)
  await page.keyboard.press('Enter')
  const code = page.getByRole('img', { name: '临时收件二维码' })
  await code.evaluate(image => image.decode())
  await code.waitFor()
  assert.equal(links, 1)
  await page.waitForTimeout(850)
  await shot(page, 'control-qr-fixture')
  const dark = button(page, '深色')
  await tabTo(page, dark)
  await page.keyboard.press('Space')
  await page.locator('html[data-theme=dark]').waitFor({ state: 'attached' })
  assert.equal(await dark.getAttribute('aria-pressed'), 'true')
  assert(await dark.evaluate(el => el.matches(':focus-visible')))
  await page.waitForTimeout(850)
  await page.keyboard.press('Tab')
  assert(await button(page, '自动').evaluate(el => el.matches(':focus-visible')))
  assert(await code.isVisible())
  assert.equal(links, 1)
  await page.waitForTimeout(550)
}

async function startService(browser, control, root) {
  const shared = join(root, 'shared')
  const empty = join(shared, 'empty')
  await mkdir(empty, { recursive: true })
  // The quick-mode process has exited. Only this fresh, unrecorded context
  // redeems the new launch key and sees the service settings form.
  const page = await newPage(browser)
  try {
    await page.goto(control.href)
    await button(page, '长期服务').click()
    await text(page, '首次启动需设置管理员密码').waitFor()
    assert(!new URL(page.url()).hash)

    await button(page, '编辑收件箱').click()
    const editor = page.getByRole('dialog', { name: '编辑共享内容' })
    await editor.getByLabel('目录路径').fill(shared)
    await editor.getByLabel('允许浏览和下载').check()
    await editor.getByLabel('允许上传').check()
    await button(editor, '应用更改').click()
    await editor.waitFor({ state: 'hidden' })

    await button(page, '保存并启动').click()
    const form = page.getByRole('dialog', { name: '长期服务设置' })
    const host = '127.0.0.1'
    const port = await freePort()
    const origin = `http://${host}:${port}`
    const admin = password()
    const guest = password()
    await form.getByLabel('监听 IP').fill(host)
    await form.getByRole('spinbutton', { name: '端口' }).fill(String(port))
    await form.getByLabel('管理员账号').fill(adminUsername)
    await form.getByLabel('管理员密码').fill(admin)
    await form.getByRole('switch', { name: '允许普通账号 guest 登录' }).check()
    await form.getByLabel('guest 密码').fill(guest)

    // Saving refreshes state once before start. Observe the subsequent running
    // state from the UI's own GET, without reading the credential-bearing POST.
    const [response] = await Promise.all([
      page.waitForResponse(async res => res.url() === `${control.origin}/control/api/state` && res.ok() && (await res.json()).running),
      button(form, '保存并启动').click(),
    ])
    const { settings, adminConfigured, guestEnabled } = await response.json()
    assert(adminConfigured && guestEnabled && settings.username === adminUsername)
    assert(settings.mode === 'server' && settings.host === host && settings.port === port)
    const directory = settings.resources.find(resource => resource.path === shared)
    assert(directory?.id && directory.type === 'directory' && directory.allowDownload && directory.allowUpload)
    await text(page, origin).waitFor()
    assert.equal(await link(page, '打开管理').getAttribute('href'), origin)
    return { origin, shared, empty, dirId: directory.id, admin, guest }
  } finally {
    await page.close()
  }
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
    dialog.locator('form button[type=submit]').click(),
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

async function uploadAcrossNavigation(page, service) {
  await page.locator('input[type=file]').setInputFiles(batch)
  await text(page, 'empty.txt').waitFor()
  await shot(page, 'upload-batch')

  // Hold the real requests until navigation. No canned responses or large files:
  // the first upload must survive unmount, and the second must still start.
  const endpoint = `${service.origin}/api/files/upload-raw-by-lease`
  const gate = Promise.withResolvers()
  await page.route(endpoint, async route => {
    await gate.promise
    await route.continue().catch(() => {}) // An aborted request fails the response count below.
  }, { times: batch.length })
  let count = 0
  try {
    await Promise.all([page.waitForRequest(endpoint), button(page, '开始上传').click()])
    await link(page, '查看文件').click()
    await page.getByRole('heading', { name: '文件', exact: true }).waitFor()
    const destination = new URL(page.url())
    assert.equal(destination.pathname, '/files')
    assert.equal(destination.searchParams.get('dirId'), service.dirId)
    const dock = page.getByRole('complementary', { name: '上传任务' })
    await button(dock, '取消当前上传').waitFor()
    await text(dock, '已上传 0 / 2').waitFor()
    await shot(page, 'tasks-active')
    const complete = page.waitForResponse(res => res.url() === endpoint && res.ok() && ++count === batch.length)
    gate.resolve()
    assert.equal(await (await complete).finished(), null)
    await text(dock, '已上传 2 / 2').waitFor()
    await button(dock, '关闭上传浮窗').click()
  } finally {
    gate.resolve()
  }
  for (const item of batch) assert.deepEqual(await readFile(join(service.shared, item.name)), item.buffer)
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
}

async function sendPublicFile(page, directory, item) {
  await page.locator('.share-card input[type=file]').setInputFiles(item)
  await button(page, '开始上传').click()
  await page.locator('[data-status=success]').waitFor()
  await page.getByRole('heading', { name: '上传完成' }).waitFor()
  assert.deepEqual(await readFile(join(directory, item.name)), item.buffer)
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
  if (kind === 'download') await shot(admin, 'share-settings')
  await panel.locator('button[type=submit]').click()
  const share = new URL(await panel.locator('input[readonly]').inputValue())
  assert(share.origin === service.origin && /^\/share\/[^/]+$/.test(share.pathname))
  await button(panel, '关闭').click()
  await panel.waitFor({ state: 'hidden' })
  const page = await newPage(browser, phone, 'dark')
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
  const info = await page.request.get(`${service.origin}/t/${share.pathname.split('/').at(-1)}/info`)
  assert(info.ok())
  const state = await info.json()
  assert(state.valid === false && state.reason === 'exhausted')
  await page.reload()
  await page.getByRole('heading', { name: /失效|已用尽|次数上限/ }).waitFor()
  assert.equal(await page.locator('input[type=file]').count(), 0)
  assert.equal(await button(page, '下载文件').count(), 0)
  await page.close()
}

async function run() {
  process.env.TMPDIR = resolve('../../.slim/temp')
  await mkdir(process.env.TMPDIR, { recursive: true })
  await mkdir(output, { recursive: true })
  const browser = await step('Launch Chromium', () => chromium.launch())
  try {
    await step('Offline QR fixture: keyboard, motion and theme', () => qrPreview(browser))
    await withDesktop(async (control, root) => {
      const quick = await step('Quick mode: loopback inbox, upload and cancel from desktop', () => quickInbox(browser, control))
      const target = await step('Quick mode: keep the selected inbox after saving mixed resources', () => checkQuickTarget(browser, root, quick))
      await step('Quick mode: cancel an active upload while quit is draining', () =>
        cancelInboxTransfer(quick.page, quick.origin, target.path, target.destination, { quitting: true }))
      await quick.page.close()
    })
    await withDesktop(async (control, root) => {
      const service = await step('Desktop: configure and start the long-term service through the UI', () => startService(browser, control, root))
      const admin = await newPage(browser)
      await step('Administrator: browse and select an empty directory', () => pickEmpty(admin, service))
      const guest = await newPage(browser, phone, 'dark')
      await step('Guest: refresh login, return to upload and refresh again', () => loginAfterRefresh(guest, service))
      await step('Guest: navigate during small and zero-byte uploads', () => uploadAcrossNavigation(guest, service))
      const guestId = await step('Managed guest: no password form and API rejects changes', () => checkManagedGuest(guest, service))
      await step('Personal account: password change notice and new login', () => changePassword(browser, admin, service, guestId))
      await step('Anonymous: use a single-use download', () => oneTimeShare(browser, admin, service, 'download'))
      await step('Anonymous: use a single-use upload', () => oneTimeShare(browser, admin, service, 'upload'))
    })
  } finally {
    await browser.close()
  }
}

run().catch(async error => {
  if (report.at(-1)?.status !== 'failed') {
    report.push({ name: 'Fixture setup or teardown', status: 'failed', location: error.stack?.match(/(?:browser|desktop)\.mjs:\d+:\d+/g) })
    await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2)).catch(() => {})
  }
  console.error('Browser regression failed. See the sanitized report and screenshots.')
  process.exitCode = 1
})
