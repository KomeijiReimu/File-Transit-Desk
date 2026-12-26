// Two independent Chromium processes. lan.sh supplies an isolated veth pair,
// clean profiles and a private rendezvous directory. Never print browser errors.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { button, confirmDelivery, dialog, resource } from './control.mjs'
import { tap } from './visitor.mjs'

const role = process.argv[2]
const { LAN_ROOT: root, DESKTOP_BIN: binary } = process.env
const server = '192.168.97.1'
const file = (name, text) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(text) })
const incoming = file('from-phone.txt', 'Phone → desktop\n虚拟局域网收件\n')
const outgoing = file('from-desk.txt', 'Desktop → phone\n虚拟局域网下载\n')
const question = '已收到电脑发来的文件。手机的文件收到了吗？'
const answer = '收到了。'
let stage = 'environment'

async function checkEnvironment() {
  const env = process.env
  assert(process.platform === 'linux' && process.getuid() !== 0 && process.geteuid() !== 0)
  assert(env.GITHUB_ACTIONS === 'true' && env.RUNNER_ENVIRONMENT === 'github-hosted')
  assert(process.argv.length === 3 && ['desk', 'visitor'].includes(role))
  assert(root && isAbsolute(root) && await realpath(root) === root)
  const dir = await lstat(root)
  assert(dir.isDirectory() && dir.uid === process.getuid() && !(dir.mode & 0o077))
  assert(env.HOME === join(root, role) && env.TMPDIR === env.HOME && env.XDG_CONFIG_HOME === join(env.HOME, 'config'))
  assert(binary === join(root, 'install/desktop') && await realpath(binary) === binary)
  assert(env.PATH.split(':')[0] === join(root, 'bin'))
  const interfaces = networkInterfaces()
  assert(Object.keys(interfaces).every(name => name === 'lo' || name === 'eth0'))
  assert(interfaces.lo.some(ip => ip.internal && ip.address === '127.0.0.1'))
  const cidr = `${role === 'desk' ? server : '192.168.97.2'}/30`
  assert(interfaces.eth0.some(ip => ip.cidr === cidr))
  assert(interfaces.eth0.every(ip => ip.cidr === cidr || ip.family === 'IPv6' && ip.address.startsWith('fe80:')))
  assert(!/^\S+\s+00000000\s/m.test(await readFile('/proc/net/route', 'utf8')))
}

// Atomic, single-writer milestones. The peer gets only the validated public
// origin and completion signals, never the control URL, cookies or file bytes.
async function publish(name, value = 'ok') {
  const path = join(root, name)
  await writeFile(`${path}.part`, `${value}\n`, { flag: 'wx', mode: 0o600 })
  await rename(`${path}.part`, path)
}

async function receive(name) {
  const path = join(root, name)
  const deadline = Date.now() + 40_000
  while (Date.now() < deadline) {
    try {
      const meta = await lstat(path)
      assert(meta.isFile() && meta.uid === process.getuid() && !(meta.mode & 0o077) && meta.size <= 1024)
      const line = await readFile(path, 'utf8')
      assert(/^[^\r\n]+\n$/.test(line))
      return line.slice(0, -1)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    const peerFailed = await lstat(join(root, 'failed')).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    assert(!peerFailed)
    await delay(100)
  }
  throw new Error('timeout')
}

function publicOrigin(value) {
  assert(/^http:\/\/192\.168\.97\.1:[1-9]\d{0,4}\/?$/.test(value))
  const url = new URL(value)
  assert(url.hostname === server && url.port && (value === url.origin || value === `${url.origin}/`))
  return url.origin
}

// Mirror the control UI's empty-list fallback. While running, every advertised
// address must still be the single allowed LAN origin, with or without '/'.
function advertised(state) {
  return (state.addresses ?? []).map(publicOrigin)
}

// Observe the UI's own POST and the corresponding state read. Do not submit
// settings or lifecycle commands from the test, even on the first launch.
async function change(page, api, action, trigger, matches) {
  let acknowledged = false
  const [write, read] = await Promise.all([
    page.waitForResponse(response => {
      if (response.url() !== `${api}/${action}` || response.request().method() !== 'POST') return false
      acknowledged = response.ok()
      return true
    }),
    page.waitForResponse(async response => {
      if (!acknowledged || response.url() !== `${api}/state` || !response.ok()) return false
      const state = await response.json().catch(() => null)
      return state && !state.stopping && matches(state)
    }),
    trigger.click(),
  ])
  assert(write.ok())
  return read.json()
}

async function desk(page) {
  stage = 'launch'
  const child = spawn(binary, [], { stdio: 'ignore' })
  await once(child, 'spawn')
  const exited = once(child, 'exit')
  try {
    const launch = await receive('control.url')
    await unlink(join(root, 'control.url'))
    assert(/^http:\/\/127\.0\.0\.1:\d+\/control#key=[\w-]+$/.test(launch))
    const { origin } = new URL(launch)
    const api = `${origin}/control/api`
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin })
    const commands = []
    page.on('request', request => {
      const url = new URL(request.url())
      if (url.origin === origin && request.method() === 'POST') commands.push(url.pathname)
    })
    stage = 'storage'
    const [response] = await Promise.all([page.waitForResponse(`${api}/storage`), page.goto(launch)])
    const storage = await response.json()
    const data = join(root, 'install/data')
    assert(response.ok() && !storage.root && !storage.fixed && !storage.existing && storage.portable === data)
    const panel = dialog(page, '选择数据位置')
    const portable = panel.getByRole('radio', { name: '程序所在目录', exact: true })
    if (!await portable.isChecked()) await portable.locator('..').click()
    assert(await portable.isChecked())
    const initial = await change(page, api, 'storage', button(panel, '继续'), state => !state.running)
    const inbox = join(data, 'desk-inbox')
    assert(initial.inbox === inbox && initial.settings.access === 'open' && initial.settings.autoHost)
    assert(!initial.adminConfigured && !initial.guestEnabled && initial.settings.host === server)
    assert.deepEqual(advertised(initial), [])
    await panel.waitFor({ state: 'hidden' })
    assert.equal(await dialog(page, '设置').count(), 0)
    assert(!new URL(page.url()).hash)

    stage = 'start'
    const live = await change(page, api, 'start', button(page, '开启共享'), state => state.running)
    await button(page, '停止共享').waitFor()
    assert.equal(await page.getByRole('dialog').count(), 0)
    assert(live.settings.access === 'open' && live.settings.host === server && live.managementId)
    assert.deepEqual(commands, ['/control/api/exchange', '/control/api/storage', '/control/api/start'])
    stage = 'copy'
    const qr = page.getByRole('img', { name: '局域网共享二维码', exact: true })
    await qr.waitFor()
    assert(await qr.evaluate(async image => {
      await image.decode()
      return image.src.startsWith('data:image/png;') && image.naturalWidth > 0 && image.naturalWidth === image.naturalHeight
    }))
    await button(page, '复制链接').click()
    await page.getByText('已复制', { exact: true }).waitFor()
    const address = publicOrigin(await page.evaluate(() => navigator.clipboard.readText()))
    assert(address === `http://${server}:${live.settings.port}`)
    assert.deepEqual(advertised(live), [address])
    assert(publicOrigin(await page.getByTestId('host-address').innerText()) === address)
    await publish('address', address)

    stage = 'inbox'
    assert(await receive('uploaded') === 'ok')
    await confirmDelivery({ page, inbox }, incoming.name)
    assert((await readFile(join(inbox, incoming.name))).equals(incoming.buffer))
    stage = 'wait-for-idle-phone'
    assert(await receive('watching') === 'ok')
    stage = 'import'
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'), button(page, '拖入文件或文件夹，点此导入文件副本').click(),
    ])
    await chooser.setFiles(outgoing)
    const form = dialog(page, '导入文件')
    await form.getByRole('listitem').filter({ hasText: outgoing.name }).waitFor()
    const saved = await change(page, api, 'save', button(form, '导入'), state => state.running &&
      state.settings.resources.some(item => item.name === outgoing.name && item.type === 'file' && item.allowDownload && !item.allowUpload))
    assert(saved.managementId === live.managementId && saved.settings.access === 'open')
    assert.deepEqual(advertised(saved), [address])
    await resource(page, outgoing.name).waitFor()
    const hint = page.getByText('已添加 1 个文件副本。在手机的共享首页点文件旁的「下载」。', { exact: true })
    await hint.waitFor()
    await publish('imported')
    // Do not delay the peer's discovery clock or capture the private control
    // address, QR code or local paths. Only the confirmed notice is in scope.
    await mkdir('artifacts', { recursive: true })
    await hint.screenshot({ path: 'artifacts/lan-desktop-download-hint.png', animations: 'disabled' })

    stage = 'enable-chat'
    assert(await receive('downloaded') === 'ok')
    assert.deepEqual(commands, ['exchange', 'storage', 'start', 'import', 'save'].map(name => `/control/api/${name}`))
    await button(page, '设置').click()
    const settings = dialog(page, '设置')
    await button(settings, '访问方式').click()
    const optIn = settings.getByRole('switch', { name: '允许访客发送消息', exact: true })
    assert(!await optIn.isChecked())
    await optIn.check()
    const chatting = await change(page, api, 'save', button(settings, '保存设置'), state => state.running && state.settings.visitorChat)
    assert(chatting.settings.access === 'open' && chatting.managementId !== live.managementId)
    assert.deepEqual(advertised(chatting), [address])
    await settings.waitFor({ state: 'hidden' })
    await publish('chat-enabled')

    stage = 'reply'
    assert(await receive('asked') === 'ok')
    await button(page, '消息').click()
    const messages = dialog(page, '消息')
    await messages.getByText(question, { exact: true }).waitFor()
    await messages.getByRole('textbox', { name: '消息内容' }).fill(answer)
    await button(messages, '发送').click()
    await messages.getByText(answer, { exact: true }).waitFor()
    await button(messages, '关闭').click()
    assert(await receive('answered') === 'ok')

    stage = 'stop'
    const stopped = await change(page, api, 'stop', button(page, '停止共享'), state => !state.running)
    await button(page, '开启共享').waitFor()
    await qr.waitFor({ state: 'hidden' })
    assert.deepEqual(advertised(stopped), [])
    assert.deepEqual(commands, ['exchange', 'storage', 'start', 'import', 'save', 'save', 'message', 'stop'].map(name => `/control/api/${name}`))
    await publish('stopped')
    assert(await receive('verified') === 'ok')
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    const force = setTimeout(() => child.kill('SIGKILL'), 6000)
    const [code] = await exited
    clearTimeout(force)
    assert.equal(code, 0)
  }
}

async function downloadFromHome(page, address, binding, { direct = false } = {}) {
  const open = button(page, `打开 ${outgoing.name}`)
  await open.waitFor()
  assert(page.url() === `${address}/files`)
  assert.equal(await button(page, '返回上级').count(), 0)
  assert(await button(page, '发送文件').isVisible() && !await button(page, '打开 收件箱').count())
  assert(!await page.getByText(incoming.name, { exact: true }).count())
  if (!direct) await tap(open)
  const table = page.getByRole('table', { name: direct ? '共享位置' : '文件列表', exact: true })
  const action = button(table, `下载 ${outgoing.name}`)
  await action.waitFor()
  assert.equal(await button(page, '发送文件').count(), direct ? 1 : 0)
  if (direct) {
    assert(await action.evaluate(el => {
      const r = el.getBoundingClientRect()
      return r.width >= 44 && r.height >= 44 && r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight
    }))
  }
  const [lease, download] = await Promise.all([
    page.waitForResponse(`${address}/api/files/download-lease`), page.waitForEvent('download'), tap(action),
  ])
  assert(lease.ok() && lease.request().method() === 'POST' && new URL(download.url()).origin === address)
  const selected = lease.request().postDataJSON()
  assert(selected.dirId && selected.resourceVersion)
  if (direct) assert.equal(selected.path, '')
  assert(binding && await lease.request().headerValue('X-Session-Binding') === binding)
  assert((await readFile(await download.path())).equals(outgoing.buffer))
  if (direct) {
    assert(await open.isVisible() && await button(page, '发送文件').isVisible())
    assert.equal(await button(page, '返回上级').count(), 0)
  }
}

// A separate browser context stays on the inbox while the first phone remains
// on /upload. Do not release the desktop import until this phone is ready.
async function idlePhone(browser, options, address, uploaderBinding) {
  stage = 'idle-inbox'
  const page = await browser.newPage(options)
  page.setDefaultTimeout(12_000)
  let visits = 0, errors = 0, navigations = 0
  page.on('pageerror', () => { errors++ })
  page.on('request', request => { if (request.url() === `${address}/api/auth/visit`) visits++ })
  try {
    const [visit, list] = await Promise.all([
      page.waitForResponse(`${address}/api/auth/visit`), page.waitForResponse(`${address}/api/files/list?*`), page.goto(address),
    ])
    assert(visit.ok() && visit.request().method() === 'POST' && list.ok())
    const identity = await visit.json()
    const binding = identity.sessionBinding
    assert(identity.authenticated && identity.authMethod === 'visitor' && identity.access === 'open')
    assert(binding && binding !== uploaderBinding && await list.request().headerValue('X-Session-Binding') === binding)
    const inbox = await list.json()
    assert(inbox.canUpload && !inbox.canDownload && inbox.scannedEntries === 0)
    assert.deepEqual(inbox.entries, [])
    assert(!JSON.stringify(inbox).includes(incoming.name))
    await page.waitForURL(`${address}/files`)
    await page.getByRole('heading', { name: '收件箱', exact: true }).waitFor()
    await page.getByText('只能发送文件，无法查看这里的内容。', { exact: true }).waitFor()
    await button(page, '发送文件').waitFor()
    const open = button(page, `打开 ${outgoing.name}`)
    assert.equal(await open.count(), 0)
    assert(!await page.getByText(incoming.name, { exact: true }).count())
    const original = await page.evaluateHandle(() => document)
    assert(await original.evaluate(doc => doc.visibilityState === 'visible'))
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations++ })
    await publish('watching')
    stage = 'idle-wait-import'
    assert(await receive('imported') === 'ok')
    stage = 'idle-auto-discovery'
    const start = performance.now()
    await open.waitFor({ timeout: 15_000 })
    const elapsed = Math.round(performance.now() - start)
    assert.equal(navigations, 0)
    assert(page.url() === `${address}/files` && await original.evaluate(doc => doc === document && !doc.hidden))
    assert.equal(visits, 1)
    stage = 'idle-screenshot'
    await mkdir('artifacts', { recursive: true })
    await page.screenshot({ path: 'artifacts/lan-mobile-auto-discovery.png', fullPage: true, animations: 'disabled' })
    stage = 'idle-download'
    await downloadFromHome(page, address, binding, { direct: true })
    assert(await original.evaluate(doc => doc === document))
    assert.equal(navigations, 0)
    assert.equal(visits, 1)
    assert.equal(errors, 0)
    console.log(`visitor: idle-visits=1 idle-navigations=0 idle-download=1 idle-home-taps=1 discovery-after-import-signal-ms=${elapsed}`)
  } finally {
    await page.close()
  }
}

async function visitor(page, options) {
  stage = 'address'
  const address = publicOrigin(await receive('address'))
  let visits = 0
  page.on('request', request => { if (request.url() === `${address}/api/auth/visit`) visits++ })
  stage = 'visit'
  const [visit] = await Promise.all([page.waitForResponse(`${address}/api/auth/visit`), page.goto(address)])
  const identity = await visit.json()
  assert(visit.ok() && visit.request().method() === 'POST' && identity.authenticated && identity.authMethod === 'visitor' && identity.access === 'open')
  const send = button(page, '发送文件')
  await send.waitFor()
  assert(new URL(page.url()).pathname === '/files')
  assert.equal(await page.locator('input[type=password], [autocomplete=username]').count(), 0)
  await page.getByRole('heading', { name: '收件箱', exact: true }).waitFor()
  const chat = page.getByRole('link', { name: '交流', exact: true })
  assert(!identity.visitorChat && !await chat.count())
  stage = 'upload'
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), tap(send)])
  await chooser.setFiles(incoming)
  await page.waitForURL(url => url.pathname === '/upload')
  await tap(button(page, '开始上传'))
  await page.locator('.upload-queue [data-status=success]').filter({ hasText: incoming.name }).waitFor()
  await publish('uploaded')
  await idlePhone(page.context().browser(), options, address, identity.sessionBinding)

  stage = 'download'
  assert(new URL(page.url()).pathname === '/upload')
  const home = page.getByRole('link', { name: '返回首页', exact: true })
  const [dirs] = await Promise.all([page.waitForResponse(`${address}/api/dirs`), tap(home)])
  assert(dirs.ok() && identity.sessionBinding && await dirs.request().headerValue('X-Session-Binding') === identity.sessionBinding)
  await page.waitForURL(`${address}/files`)
  await downloadFromHome(page, address, identity.sessionBinding)
  assert.equal(visits, 1)
  await page.goto('about:blank')
  await publish('downloaded')

  // Enabling messages restarts the visitor service. The file round trip above
  // must use one visit; only the new policy below should require a fresh one.
  stage = 'chat'
  assert(await receive('chat-enabled') === 'ok')
  const [renewed] = await Promise.all([page.waitForResponse(`${address}/api/auth/visit`), page.goto(address)])
  const member = await renewed.json()
  assert(renewed.ok() && member.authMethod === 'visitor' && member.visitorChat === true && member.sessionBinding)
  assert(member.sessionBinding !== identity.sessionBinding && visits === 2)
  const open = button(page, `打开 ${outgoing.name}`)
  await open.waitFor()
  await tap(chat)
  await page.waitForURL(`${address}/chat`)
  const room = page.getByRole('region', { name: '交流', exact: true })
  await room.getByText('还没有消息', { exact: true }).waitFor()
  await room.getByRole('textbox', { name: '消息内容' }).fill(question)
  await tap(button(room, '发送消息'))
  await room.getByText(question, { exact: true }).waitFor()
  await publish('asked')
  await room.getByText(answer, { exact: true }).waitFor()
  assert(!/192\.168\.97\.[12]/.test(await room.textContent()))
  await tap(page.getByRole('link', { name: '首页', exact: true }))
  await open.waitFor()
  assert.equal(visits, 2)
  await page.goto('about:blank')
  await publish('answered')
  stage = 'verify-stop'
  assert(await receive('stopped') === 'ok')
  await assert.rejects(page.request.get(address, { timeout: 3000, maxRedirects: 0 }), /ECONNREFUSED/)
  await publish('verified')
}

async function run() {
  await checkEnvironment()
  stage = 'chromium'
  const browser = await chromium.launch()
  try {
    const mobile = role === 'visitor'
    const options = {
      locale: 'zh-CN', reducedMotion: 'reduce', serviceWorkers: 'block', hasTouch: mobile, isMobile: mobile,
      viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 850 },
    }
    const page = await browser.newPage(options)
    page.setDefaultTimeout(12_000)
    let errors = 0
    page.on('pageerror', () => { errors++ })
    await (mobile ? visitor(page, options) : desk(page))
    assert.equal(errors, 0)
  } finally {
    await browser.close()
  }
  console.log(role === 'desk' ? 'desk: storage=1 start=1 inbox=1 import=1 reply=1 stop=1' : 'visitor: file-visits=1 upload=1 download=1 chat-rejoin=1 reply-received=1 stop-verified=1')
}

run().catch(async error => {
  process.exitCode = 1
  if (stage !== 'environment') await publish('failed').catch(() => {})
  const line = error.stack?.match(/lan\.mjs:(\d+):\d+/)?.[1] ?? 0
  const node = ['desk', 'visitor'].includes(role) ? role : 'guard'
  const kind = error.name === 'TimeoutError' ? 'timeout' : error.code === 'ERR_ASSERTION' ? 'assertion' : 'other'
  console.error(`${node}: ${stage} failed kind=${kind} line=${line}`)
})
