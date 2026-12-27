import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { guardLoopback } from './desktop.mjs'
import { accessPassword } from './visitor.mjs'

export const adminUsername = 'e2e-admin'
export const button = (scope, name) => scope.getByRole('button', { name, exact: true })
export const dialog = (page, name) => page.getByRole('dialog', { name, exact: true })
export const resource = (page, name) => page.getByTestId('host-resource').filter({ has: button(page, name) })

export async function connectDesk(page, control, root, previousPort) {
  const endpoint = await guardLoopback(page, control, previousPort)
  const api = `${control.origin}/control/api`
  const [response] = await Promise.all([page.waitForResponse(`${api}/state`), page.goto(control.href)])
  assert(response.ok())
  const state = await response.json()
  await button(page, '开启共享').waitFor()
  assert(!new URL(page.url()).hash)
  assert(!state.running && !state.stopping)
  if (previousPort === undefined) {
    assert(state.settings.mode === 'quick' && state.settings.access === 'open')
  } else {
    assert(state.settings.mode === 'server' && state.settings.access === 'accounts' && !state.settings.remoteAdmin)
    assert(!state.settings.autoHost && state.settings.host === endpoint.host && state.settings.port === previousPort)
  }
  assert(state.inbox.startsWith(join(root, 'data') + sep))
  const desk = { page, api, ...endpoint, inbox: state.inbox, outbox: join(root, 'data', 'outbox'), state, issued: 0 }
  page.on('request', request => {
    if (request.url() === `${api}/link`) desk.issued++
  })
  return desk
}

// Do not issue lifecycle writes from the harness. Observe the UI's command and
// the matching post-command state, ignoring polls from the previous profile.
async function transition(desk, command, trigger, matches, { localOnly = false, visitorPassword } = {}) {
  const { page, api, host, port } = desk
  let acknowledged = false
  const [write, read] = await Promise.all([
    page.waitForResponse(response => {
      if (response.url() !== `${api}/${command}` || response.request().method() !== 'POST') return false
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
  assert(write.ok() && write.request().method() === 'POST')
  const state = await read.json()
  if (visitorPassword !== undefined) {
    const submitted = write.request().postDataJSON()
    assert(submitted.accessPassword === visitorPassword && !submitted.password && !submitted.guestPassword)
    assert(!submitted.remoteAdmin && !submitted.registrationEnabled && !submitted.totpEnabled)
    assert(!state.settings.accessPassword && !state.adminConfigured && !state.guestEnabled)
  }
  if (command === 'save' && state.settings.access === 'accounts') {
    const submitted = write.request().postDataJSON()
    assert(submitted.remoteAdmin === !localOnly && state.settings.remoteAdmin === !localOnly)
    if (localOnly) {
      assert(!Object.hasOwn(submitted, 'password') && !Object.hasOwn(submitted, 'guestPassword'))
      assert(state.adminConfigured === false && state.guestEnabled === false)
    }
  }
  assert(state.settings.autoHost === false && state.settings.host === host && state.settings.port === port)
  desk.state = state
  return state
}

export async function configure(desk, access, { admin, guest, visitorChat = false, localOnly = false, visitorPassword = accessPassword } = {}) {
  const { page, host, port, state: previous } = desk
  await button(page, '设置').click()
  const form = dialog(page, '设置')
  await button(form, '访问方式').click()
  const modes = form.getByRole('radiogroup', { name: '访问方式' })
  const option = modes.getByRole('radio', { name: { open: '无需密码', password: '访问密码', accounts: '账号登录' }[access], exact: true })
  if (access === 'open') {
    assert(await option.isChecked())
    assert.equal(await form.locator('input[type=password]:visible').count(), 0)
    const chat = form.getByRole('switch', { name: '允许访客发送消息', exact: true })
    assert(!await chat.isChecked())
    if (visitorChat) await chat.check()
  } else {
    // The controlled radio loads a different profile asynchronously on click.
    if (!await option.isChecked()) await option.locator('..').click()
    if (access === 'accounts') {
      const remote = form.getByRole('switch', { name: '允许浏览器登录管理员账号', exact: true })
      assert(!await remote.isChecked())
      const username = form.getByRole('textbox', { name: '管理员账号', exact: true })
      const secret = form.getByLabel('管理员密码', { exact: true })
      const allowGuest = form.getByRole('switch', { name: '允许访客访问', exact: true })
      if (localOnly) {
        assert.equal(await username.count(), 0)
        assert.equal(await secret.count(), 0)
        assert(!await allowGuest.isChecked())
      } else {
        await remote.check()
        await username.fill(adminUsername)
        await secret.fill(admin)
        await allowGuest.check()
        await form.getByLabel('访客密码').fill(guest)
      }
    } else {
      const field = form.getByLabel('访问密码', { exact: true }).and(form.locator('input[type=password]'))
      await field.waitFor()
      assert.equal(await form.locator('input[type=password], input[autocomplete=username]').count(), 1)
      assert.equal(await form.getByRole('switch', { name: /管理员|允许访客访问|允许注册/ }).count(), 0)
      assert(!await field.inputValue())
      await field.fill(visitorPassword)
    }
  }
  // Switching to accounts loads a different profile, including its network
  // defaults. Always bind the selected profile, never the outgoing one.
  await button(form, '网络').click()
  await form.getByRole('switch', { name: '自动选择网络' }).uncheck()
  await form.getByLabel('本机 IP 地址', { exact: true }).fill(host)
  await form.getByRole('spinbutton', { name: '端口' }).fill(String(port))
  const matches = next =>
    next.settings.access === access && next.settings.host === host && next.settings.port === port && next.settings.autoHost === false
    && next.running === previous.running && (access !== 'open' || Boolean(next.settings.visitorChat) === visitorChat)
  const state = await transition(desk, 'save', button(form, '保存设置'), matches, {
    localOnly, visitorPassword: access === 'password' ? visitorPassword : undefined,
  })
  await form.waitFor({ state: 'hidden' })
  if (state.running) await checkAddress(page, desk.origin)
  return state
}

export async function saveTotp(desk, form, enabled) {
  const running = desk.state.running
  const state = await transition(desk, 'save', button(form, '保存设置'), next =>
    next.settings.access === 'accounts' && next.settings.totpEnabled === enabled && next.settings.totpConfigured
    && next.running === running, { localOnly: true })
  assert(!Object.hasOwn(state.settings, 'totpSecret') && !Object.hasOwn(state.settings, 'totpCode'))
  await form.waitFor({ state: 'hidden' })
}

async function checkAddress(page, origin) {
  const address = page.getByTestId('host-address')
  await address.waitFor()
  assert(new URL((await address.innerText()).trim()).href === `${origin}/`)
  await page.getByRole('heading', { name: '仅本机可访问' }).waitFor()
  await button(page, '复制链接').waitFor()
  assert.equal(await page.getByRole('img', { name: /二维码/ }).count(), 0)
}

export async function startSharing(desk) {
  const { page, state: { settings }, host, port, issued } = desk
  assert(settings.autoHost === false && settings.host === host && settings.port === port)
  const state = await transition(desk, 'start', button(page, '开启共享'), next => next.running)
  assert.equal(state.settings.access, settings.access)
  await button(page, '停止共享').waitFor()
  assert.equal(await page.getByRole('dialog').count(), 0)
  await checkAddress(page, desk.origin)
  assert.equal(desk.issued, issued)
  return state
}

export async function stopSharing(desk) {
  await transition(desk, 'stop', button(desk.page, '停止共享'), state => !state.running)
  await button(desk.page, '开启共享').waitFor()
}

// Use the local-only administrator while the account service is stopped. This
// also verifies that restoring all users is explicit, not an omitted field.
export async function setInboxAccess(desk, username, shot) {
  const { page } = desk
  const row = resource(page, '收件箱')
  await button(row, '编辑').click()
  const form = dialog(page, '编辑共享内容')
  await checkUploadOnlyHint(form.locator('#hd-upload-only-hint'))
  const scope = form.getByRole('group', { name: '访问范围', exact: true })
  await scope.getByRole('radio', { name: username ? '指定账号' : '所有登录用户', exact: true }).check()
  if (username) {
    await scope.getByRole('checkbox', { name: username, exact: true }).check()
    await button(scope.getByRole('group', { name: '已选账号' }), `移除 ${username}`).waitFor()
    await form.getByText(/指定账号（1）和管理员.*链接将失效/).waitFor()
    await shot(page, 'desk-account-selection')
  }
  await transition(desk, 'save', button(form, '应用'), state => {
    const inbox = state.settings.resources.find(item => item.id === 'inbox')
    return !state.running && inbox?.allowUpload && !inbox.allowDownload && (username
      ? inbox.accountAccess?.mode === 'selected' && inbox.accountAccess.members.length === 1
      : !inbox.accountAccess)
  }, { localOnly: true })
  await form.waitFor({ state: 'hidden' })
  await row.getByText(/指定账号和管理员/).waitFor({ state: username ? 'visible' : 'detached' })
}

export async function checkUploadOnlyHint(hint) {
  await hint.waitFor()
  assert.equal(await hint.innerText(), '管理员仍可查看文件列表，但不能预览或下载文件。')
}

// Check both the initial submission and the committed selection. A later
// corrective save must not hide a first publication to all signed-in users.
export async function savePrivateFile(desk, trigger, item, { previous, paused = false, changeMember = false, original } = {}) {
  const writes = []
  const observe = request => {
    if (request.url() === `${desk.api}/save` && request.method() === 'POST') writes.push(request.postDataJSON())
  }
  desk.page.on('request', observe)
  try {
    const revision = desk.state.settings.revision
    const [response, next] = await Promise.all([
      desk.page.waitForResponse(`${desk.api}/save`),
      transition(desk, 'save', trigger, state => state.running && state.settings.revision !== revision &&
        state.settings.resources.some(entry => entry.name === item.name), { localOnly: true }),
    ])
    assert.equal(writes.length, 1)
    const receipt = await response.json()
    assert.equal(receipt.ok, true)
    const submissions = writes[0].resources.filter(entry => entry.name === item.name)
    assert.equal(submissions.length, 1)
    const [submitted] = submissions
    const copies = next.settings.resources.filter(entry => entry.name === item.name)
    assert.equal(copies.length, 1)
    const [saved] = copies
    assert(saved.id && saved.type === 'file' && saved.allowDownload && !saved.allowUpload)
    assert.equal(!!saved.disabled, paused)
    assert(saved.accountAccess?.mode === 'selected' && saved.accountAccess.members.length === 1)
    assert.deepEqual(submitted.accountAccess, saved.accountAccess)
    if (previous) {
      assert.equal(saved.id, previous.id)
      assert.equal(saved.path, previous.path)
      assert.equal(saved.accountAccess.members[0] !== previous.accountAccess.members[0], changeMember)
    } else {
      assert(!submitted.id)
      if (original) assert.equal(saved.path, original)
      else assert(saved.path.startsWith(desk.outbox + sep))
      assert.deepEqual(receipt.added, [{ inputPath: submitted.path, path: saved.path, id: saved.id }])
    }
    assert.deepEqual(await readFile(saved.path), item.buffer)
    await desk.page.getByRole('dialog').waitFor({ state: 'hidden' })
    const row = resource(desk.page, item.name)
    // The dialog closes before Vue applies the post-save state. Wait for the
    // existing row to settle too, including a member change that stays paused.
    const toggle = { name: `共享 ${item.name}`, exact: true }
    await row.getByRole('switch', { ...toggle, checked: !paused, disabled: false }).waitFor({ state: 'attached' })
    await row.getByText(/指定账号和管理员/).waitFor()
    if (!previous) assert.equal(await button(row, item.name).getAttribute('aria-pressed'), 'true')
    assert.equal(await button(row, '生成下载链接').count(), 0)
    assert.equal(await row.getByRole('switch', toggle).isChecked(), !paused)
    return saved
  } finally {
    desk.page.off('request', observe)
  }
}

export async function confirmDelivery({ page, inbox }, name) {
  const tabs = page.getByRole('group', { name: '文件与传输', exact: true })
  await button(tabs, '收件箱').click()
  const panel = dialog(page, '收件箱')
  await panel.getByRole('listitem').getByText(name, { exact: true }).waitFor()
  assert(await panel.locator('.hd-path').textContent() === inbox)
  await button(panel, '关闭').click()
  await panel.waitFor({ state: 'hidden' })
}

export async function confirmImportCopy(desk, item) {
  const { page, api, outbox } = desk
  const form = dialog(page, '导入文件')
  await form.getByRole('listitem').filter({ hasText: item.name }).waitFor()
  await form.getByText(/共享的是副本/).waitFor()
  const before = new Set(await readdir(outbox).catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  }))
  const matches = entry => entry.id && entry.type === 'file' && entry.name === item.name && entry.allowDownload && !entry.allowUpload
  const [copy, state] = await Promise.all([
    page.waitForResponse(`${api}/import?name=${encodeURIComponent(item.name)}`),
    transition(desk, 'save', button(form, '导入'), next => !next.running && next.settings.access === 'password'
      && next.settings.resources.some(matches)),
  ])
  assert(copy.status() === 200 && copy.request().method() === 'POST')
  assert(copy.headers()['content-type']?.startsWith('application/json'))
  const saved = state.settings.resources.find(matches)
  // The UI consumed the import receipt to perform the save. Verify the saved
  // path against the actual new copy, not a second read of Chromium's body.
  const added = (await readdir(outbox, { withFileTypes: true })).filter(entry => !before.has(entry.name))
  assert.equal(added.length, 1)
  assert(added[0].isDirectory() && added[0].name.startsWith('copy-'))
  const directory = join(outbox, added[0].name)
  assert.deepEqual(await readdir(directory), [item.name])
  assert(saved.path === join(directory, item.name))
  assert.deepEqual(await readFile(saved.path), item.buffer)
  await form.waitFor({ state: 'hidden' })
  await resource(page, item.name).waitFor()
  return saved.id
}

export async function checkUndoAddition(desk, path, item) {
  const { page } = desk
  const previous = desk.state.settings.resources
  const search = page.getByRole('searchbox', { name: '搜索名称或路径' })
  await search.fill('未匹配的共享名称')
  await page.getByText('没有找到匹配的共享内容', { exact: true }).waitFor()
  // Keep the redundant segment in the actual submitted path. The controller
  // stores a canonical path; the UI must locate that row, not a lookalike.
  const inputPath = `${dirname(path)}${sep}.${sep}${item.name}`
  assert.notEqual(inputPath, path)
  const [response, added] = await Promise.all([
    page.waitForResponse(`${desk.api}/save`),
    setResource(desk, { name: item.name, path, inputPath, file: true }),
  ])
  assert(response.request().postDataJSON().resources.some(entry => !entry.id && entry.path === inputPath))
  assert.deepEqual((await response.json()).added, [{ inputPath, path, id: added.id }])
  assert.equal(await search.inputValue(), '')
  await page.locator('#hd-undo-impact').filter({ hasText: '不删除本机文件' }).waitFor()
  const state = await transition(desk, 'save', button(page, '撤销添加'), next =>
    !next.running && next.settings.resources.every(entry => entry.id !== added.id))
  assert.deepEqual(state.settings.resources, previous)
  await resource(page, item.name).waitFor({ state: 'detached' })
  await page.getByText('已撤销添加，本机文件已保留。', { exact: true }).waitFor()
  assert.deepEqual(await readFile(path), item.buffer)
}

export async function pauseVisitorResource(desk, target) {
  const row = resource(desk.page, target.name)
  const toggle = row.getByRole('switch', { name: `共享 ${target.name}`, exact: true })
  assert(await toggle.isChecked())
  await toggle.click()
  const warning = dialog(desk.page, '暂停共享这项内容？')
  await transition(desk, 'save', button(warning, '确认暂停'), next => next.running &&
    next.settings.resources.some(item => item.id === target.id && item.path === target.path && item.disabled === true))
  await warning.waitFor({ state: 'hidden' })
  await row.getByText(/已暂停/).waitFor()
  assert(!await toggle.isChecked())
  assert.equal(await button(row, '生成收件链接').count(), 0)
}

export async function setResource(desk, { path, inputPath = path, name, file = false, download = false, upload = !file, edit = false }) {
  const { page } = desk
  const row = resource(page, name)
  const editing = edit && await row.count() === 1
  if (editing) await button(row, '编辑').click()
  else await button(page, '添加共享内容').click()
  const form = page.getByRole('dialog')
  if (!editing) await form.getByRole('radio', { name: file ? '文件' : '文件夹', exact: true }).locator('..').click()
  const field = form.getByLabel(file ? '文件路径' : '文件夹路径')
  const apply = button(form, '应用')
  if (!edit) {
    await field.fill(`${path} `)
    await form.getByRole('alert').waitFor()
    assert(await apply.isDisabled())
  }
  await field.fill(inputPath)
  if (file && !editing) {
    await form.getByText(/直接共享所选文件供下载，不另存副本/).waitFor()
    assert.equal(await field.getAttribute('aria-describedby'), 'hd-file-hint')
  }
  await form.getByLabel('显示名称').fill(name)
  if (!file) {
    await form.getByLabel('允许浏览和下载').setChecked(download)
    await form.getByLabel('允许上传').setChecked(upload)
  }
  // Hot updates may keep the same management ID. Verify the persisted resource
  // itself, including its access domain and both permission flags.
  const matches = item => item.id && item.name === name && item.path === path && item.type === (file ? 'file' : 'directory')
    && item.allowUpload === upload && item.allowDownload === (file || download)
  const state = await transition(desk, 'save', apply, next =>
    next.settings.access === desk.state.settings.access && next.settings.resources.some(matches))
  await form.waitFor({ state: 'hidden' })
  const saved = state.settings.resources.find(matches)
  await row.waitFor()
  if (!edit) assert.equal(await button(row, name).getAttribute('aria-pressed'), 'true')
  return saved
}

export async function inboxLink(page, origin, name) {
  await button(resource(page, name), '生成收件链接').click()
  const form = dialog(page, '临时收件链接')
  await form.getByRole('spinbutton', { name: /有效期/ }).fill('30')
  // A successful delivery and the half-written cancellation each need a lease.
  await form.getByRole('spinbutton', { name: '可用次数' }).fill('3')
  const [response] = await Promise.all([
    page.waitForResponse(new URL('/control/api/link', page.url()).href),
    button(form, '生成链接').click(),
  ])
  assert(response.ok())
  const { path } = await response.json()
  assert(/^\/share\/[\w.~-]+$/.test(path))
  await button(form, '复制链接').waitFor()
  assert(await form.getByRole('textbox', { name: '临时链接' }).inputValue() === origin + path)
  const qr = form.getByRole('img', { name: '临时收件二维码' })
  if (new URL(origin).hostname === '127.0.0.1') assert.equal(await qr.count(), 0)
  else {
    await qr.evaluate(image => image.decode())
    await qr.waitFor()
  }
  await button(form, '关闭').click()
  await form.waitFor({ state: 'hidden' })
  return path
}
