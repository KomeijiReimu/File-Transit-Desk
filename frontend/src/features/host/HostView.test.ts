import { flushPromises, mount, type DOMWrapper, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toDataURL } from 'qrcode'
import { formatDate } from '@/utils'
import HostView from '@/views/HostView.vue'
import type { HostState, HostTransfer, Resource, SaveRequest, Settings, StorageInfo, SystemInfo } from './control'
import ResourceEditor from './ResourceEditor.vue'
import * as folderBridge from './folderDrop'
import { isAbsolutePath, readOnlyFile, shareKind, validPassword } from './sharing'

vi.mock('qrcode', () => ({ toDataURL: vi.fn(async () => 'data:image/png;base64,qr') }))

const origin = 'http://192.168.1.9:17878'
const loopback = 'http://127.0.0.1:17878'
const address = '[data-testid="host-address"]'
const mainQR = 'img[alt="局域网共享二维码"]'
const linkQR = 'img[alt="临时收件二维码"], img[alt="临时下载二维码"]'
const totpQR = 'img[alt="绑定验证器二维码"]'
const totpSetup = { secret: 'JBSWY3DPEHPK3PXP', uri: 'otpauth://totp/Desk?secret=JBSWY3DPEHPK3PXP' }
const rows = '[data-testid="host-resource"]'
const transfer = '[data-testid="host-transfer"]'
let wrapper: VueWrapper
let state: HostState
let server: Settings
let system: SystemInfo
let storage: StorageInfo
let transfers: HostTransfer[]
let calls: { endpoint: string; request: RequestInit }[]
let saveError = ''
let afterSave: (() => void) | undefined
let afterStart: (() => void) | undefined
let afterLink: (() => void) | undefined
let delayed: Partial<Record<string, Promise<Response>>>
const requests = (name: string) => calls.filter(call => call.endpoint === name)
const payload = (name: string, index = 0) => JSON.parse(requests(name)[index].request.body as string)

function holdRequest(endpoint: string) {
  let resolve!: (response: Response | PromiseLike<Response>) => void
  delayed[endpoint] = new Promise<Response>(done => { resolve = done })
  return resolve
}

function fixture(endpoint: string, request: RequestInit) {
  calls.push({ endpoint, request })
  if (delayed[endpoint]) return delayed[endpoint]
  switch (endpoint) {
    case 'exchange': return Response.json({ session: 'session-for-tab' })
    case 'state': return Response.json(state.stopping ? { ...state, managementId: undefined } : state)
    case 'storage':
      if (request.method === 'GET') return Response.json(storage)
      storage.root = JSON.parse(request.body as string).path
      break
    case 'system': {
      const next = Response.json(system)
      delete system.pendingFile
      return next
    }
    case 'profile?mode=server': return Response.json(server)
    case 'profile?mode=quick': return Response.json(state.settings)
    case 'totp-setup': return Response.json(totpSetup)
    case 'start':
      state.running = true
      state.managementId = `generation-${requests('start').length}`
      afterStart?.()
      break
    case 'stop':
    case 'stop-now':
      state.running = false
      state.stopping = endpoint === 'stop' && state.active > 0
      state.waitingForTransfers = state.stopping
      if (!state.stopping) state.active = 0
      break
    case 'save': {
      if (saveError) return Response.json({ error: saveError }, { status: 409 })
      const { password, guestPassword, accessPassword, disableGuest, totpSecret, totpCode, dropId, resources, ...settings } = JSON.parse(request.body as string) as SaveRequest
      if (password) state.adminConfigured = true
      if (guestPassword || disableGuest) state.guestEnabled = !disableGuest
      if (totpSecret && totpCode) settings.totpConfigured = true
      // Match Go SetResources + Resources: allocate IDs first, read directories before files.
      const assigned = resources.map((r, i) => ({ ...r, id: r.id || `new${i}` }))
      const ordered = [...assigned.filter(r => r.type === 'directory'), ...assigned.filter(r => r.type === 'file')]
      state.settings = { ...settings, resources: ordered }
      afterSave?.()
      break
    }
    case 'pick': return Response.json({ path: '/home/slides.pdf' })
    case 'link': afterLink?.(); return Response.json({ path: '/share/share-token' })
    case 'transfers': return Response.json({ items: transfers })
    case 'messages?managementId=generation-1':
    case 'messages?managementId=generation-2': return Response.json({ items: [
      { id: 1, body: `消息来自 ${state.managementId}`, createdAt: '2026-01-01T00:00:00Z', mine: true, author: 'admin' },
    ] })
    case 'update': return Response.json({ version: 'v2', url: 'https://example.org/v2', current: false })
    case 'import?name=A%20%26%20B.pdf': return Response.json({ path: '/data/copies/123.pdf' })
    case 'import?name=extra.txt': return Response.json({ path: '/data/copies/456.txt' })
  }
  return Response.json({ ok: true })
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.mocked(toDataURL).mockClear()
  sessionStorage.clear()
  history.replaceState({ current: '/control#key=once' }, '', '/control#key=once')
  state = {
    settings: {
      mode: 'quick', access: 'open', host: '192.168.1.9', port: 17878, username: '',
      autoHost: true, uploadMaxMB: 128, uploadMaxFileMB: 64,
      resources: [
        { id: 'inbox', name: '收件箱', type: 'directory', path: '/home/inbox', allowUpload: true, allowDownload: false },
        { ...readOnlyFile('/home/notes.txt'), id: 'notes' },
      ],
    },
    managementId: '', active: 0, running: false, stopping: false, addresses: [origin], interfaces: ['127.0.0.1', '192.168.1.9'],
    inbox: '/home/inbox', adminConfigured: false, guestEnabled: false,
  }
  server = {
    ...state.settings, mode: 'server', access: 'accounts', username: 'admin',
    registrationEnabled: false, registrationApprovalRequired: false, remoteAdmin: false,
    totpEnabled: false, totpConfigured: false,
    resources: [{ ...readOnlyFile('/home/server.txt'), id: 'long' }],
  }
  storage = { root: '/data', portable: '/app/data', system: '/home/user/data', fixed: false, existing: false }
  transfers = [{ id: 't', direction: 'upload', fileName: 'a.txt', bytes: 10, total: 20, cancellable: true }]
  system = { autostart: false, autostartSupported: true, contextMenu: false, contextMenuSupported: true, platform: 'windows', version: 'v1' }
  calls = []
  saveError = ''
  afterSave = afterStart = afterLink = undefined
  delayed = {}
  vi.stubGlobal('fetch', vi.fn(async (url: string, request: RequestInit) => fixture(url.replace('/control/api/', ''), request)))
})

afterEach(() => {
  wrapper?.unmount()
  document.body.replaceChildren()
  sessionStorage.clear()
  history.replaceState({}, '', '/')
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function openDesk() {
  if (state.running && !state.managementId) state.managementId = 'generation-1'
  wrapper = mount(HostView, { attachTo: document.body })
  return flushPromises()
}

// Vue Test Utils has no getByRole. Resolve the label sources used by our
// native forms, keeping row actions and duplicated dialog buttons scoped.
type Scope = Pick<VueWrapper, 'findAll'>

function nameOf(element: Element) {
  const ids = element.getAttribute('aria-labelledby')
  if (ids) return ids.split(/\s+/).map(id => document.getElementById(id)?.textContent?.trim()).join(' ')
  const label = element.getAttribute('aria-label')
  if (label) return label
  const source = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement
    ? element.labels?.[0] ?? element.closest('label') : element
  if (!source) return
  const copy = source.cloneNode(true) as Element
  copy.querySelectorAll('[aria-hidden="true"]').forEach(node => node.remove())
  return copy.textContent?.trim()
}

function named<T extends Element>(selector: string, name: string, scope: Scope = wrapper) {
  const options = scope.findAll<T>(selector)
  const matches = options.filter(item => nameOf(item.element) === name)
  expect(matches, `${selector}「${name}」，可选：${options.map(item => nameOf(item.element)).join('、')}`).toHaveLength(1)
  return matches[0]
}

const button = (name: string, scope?: Scope) => named<HTMLButtonElement>('button', name, scope)
const dialog = (name: string) => named('dialog', name)
const field = (name: string) => named<HTMLInputElement | HTMLTextAreaElement>('dialog input:not([type="radio"]), dialog textarea', name)
const radio = (name: string) => named<HTMLInputElement>('dialog input[type="radio"]', name)
const toggle = (name: string) => named<HTMLInputElement>('dialog [role="switch"]', name)
const switchNames = () => dialog('设置').findAll('[role="switch"]').map(control => nameOf(control.element))
const resourceSwitch = (name: string) => named<HTMLInputElement>('[role="switch"]', `共享 ${name}`, row(name))

function expectAdminFieldsHidden() {
  expect(toggle('允许浏览器登录管理员账号').element.checked).toBe(false)
  const names = dialog('设置').findAll('input').map(input => nameOf(input.element))
  expect(names).not.toContain('管理员账号')
  expect(names).not.toContain('管理员密码')
}

async function press(control: DOMWrapper<HTMLElement>) {
  expect(control.element.matches(':disabled, [aria-disabled="true"]')).toBe(false)
  control.element.focus()
  await control.trigger('click')
  await flushPromises()
}

const click = (name: string, scope?: Scope) => press(button(name, scope))

function row(name: string) {
  const matches = wrapper.findAll(rows).filter(item => item.findAll('button[aria-pressed]').some(b => nameOf(b.element) === name))
  expect(matches, `共享文件：${name}`).toHaveLength(1)
  return matches[0]
}

function selectedName() {
  const selected = wrapper.findAll(`${rows} button[aria-pressed="true"]`)
  expect(selected.length).toBeLessThanOrEqual(1)
  return selected.length ? nameOf(selected[0].element) : null
}

async function newDirectory() {
  await click('添加共享内容')
  dialog('添加共享内容')
  await press(radio('文件夹'))
  await field('允许浏览和下载').setValue(false)
  await field('允许上传').setValue(true)
  return field('文件夹路径')
}

async function addDirectory(path: string) {
  await (await newDirectory()).setValue(path)
  await click('应用')
}

async function openLink(name: string, kind: '收件' | '下载') {
  await click(`生成${kind}链接`, row(name))
  expect(selectedName()).toBe(name)
  return dialog(`临时${kind}链接`)
}

async function issue(name: string, kind: '收件' | '下载') {
  await openLink(name, kind)
  await click('生成链接')
}

function expectLink(target: Resource, index = 0) {
  expect(payload('link', index)).toMatchObject({
    id: target.id, kind: target.type === 'file' ? 'download' : 'upload', expected: target, managementId: state.managementId,
  })
  expect(payload('link', index).expected).toEqual(target)
}

function expectNoTemporaryLink() {
  expect(wrapper.find(linkQR).exists()).toBe(false)
  expect(wrapper.findAll('input, textarea').some(input => (input.element as HTMLInputElement).value.includes('share-token'))).toBe(false)
}

async function poll() {
  await vi.advanceTimersByTimeAsync(3100)
  await flushPromises()
}

async function confirmQuit() {
  await click('退出程序')
  await click('确认退出', dialog('退出文件传输台？'))
}

describe('本机控制中心', () => {
  it('没有启动凭证或已存会话时不读取设置', async () => {
    history.replaceState({}, '', '/control')
    await openDesk()
    expect(calls).toEqual([])
    expect(wrapper.text()).toContain('重新打开控制中心')
  })

  it('先移除启动凭证，仅凭当前标签页的会话重载', async () => {
    const ready = openDesk()
    expect(location.hash).toBe('')
    expect(history.state.current).toBe('/control')
    await ready
    expect(payload('exchange')).toEqual({ key: 'once' })
    expect(new Headers(requests('exchange')[0].request.headers).has('Authorization')).toBe(false)
    expect(new Headers(requests('state')[0].request.headers).get('Authorization')).toBe('Bearer session-for-tab')
    expect(wrapper.html()).not.toContain('session-for-tab')
    expect(sessionStorage.length).toBe(1)
    wrapper.unmount()
    await openDesk()
    expect(requests('exchange')).toHaveLength(1)
    expect(requests('state')).toHaveLength(2)
    expect(requests('update')).toHaveLength(0)
    await confirmQuit()
    expect(sessionStorage.length).toBe(0)
    expect(wrapper.text()).toContain('程序已退出')
  })

  it('首次打开只读取数据位置；确认默认程序目录后进入主页，不启动共享', async () => {
    storage.root = ''
    await openDesk()
    expect(dialog('选择数据位置').text()).toContain('默认收件箱和应用设置')
    expect(radio('程序所在目录').element.checked).toBe(true)
    expect(calls.map(call => call.endpoint)).toEqual(['exchange', 'storage'])
    await click('继续')
    expect(payload('storage', 1)).toEqual({ path: storage.portable, migrate: false })
    expect(calls.map(call => call.endpoint)).toEqual(['exchange', 'storage', 'storage', 'storage', 'state', 'system'])
    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(button('开启共享').element.disabled).toBe(false)
  })

  it('存在旧数据时，按用户所选路径和迁移选项提交；失败不加载主页', async () => {
    storage.root = ''
    storage.existing = true
    await openDesk()
    expect(radio('系统数据目录').element.checked).toBe(true)
    await press(radio('自定义位置'))
    const path = '/home/共享 数据'
    await field('数据文件夹').setValue(path)
    await field('迁移现有数据').setValue(true)
    delayed.storage = Promise.resolve(Response.json({ error: '目录不可写' }, { status: 409 }))
    await click('继续')
    expect(payload('storage', 1)).toEqual({ path, migrate: true })
    expect(dialog('选择数据位置').get('[role="alert"]').text()).toContain('目录不可写')
    expect(requests('state')).toHaveLength(0)
    delete delayed.storage
    await press(radio('系统数据目录'))
    expect(wrapper.find('dialog input[type="checkbox"]').exists()).toBe(false)
    await click('继续')
    expect(payload('storage', 2)).toEqual({ path: storage.system, migrate: false })
    expect(requests('start')).toHaveLength(0)
  })

  describe('设置中的数据迁移', () => {
    async function migrationDisabled(expected: boolean) {
      await click('数据位置')
      const migrate = button('迁移数据', dialog('设置'))
      expect(migrate.element.disabled).toBe(expected)
      expect(dialog('设置').text().includes('请先保存或取消修改，再迁移数据。')).toBe(expected)
    }

    it('修改端口后禁止迁移，保留各页输入；恢复全部改动后可进入迁移', async () => {
      state.settings.autoHost = false
      await openDesk()
      await click('设置')
      await field('端口').setValue('18080')
      await migrationDisabled(true)
      button('迁移数据').element.click()
      await flushPromises()
      await click('上传限制')
      await field('每次上传总量（MB）').setValue('256')
      await field('单个文件大小（MB）').setValue('80')
      await click('网络')
      expect(field('端口').element.value).toBe('18080')
      await field('端口').setValue('17878')
      await migrationDisabled(true)
      await click('上传限制')
      expect(field('每次上传总量（MB）').element.value).toBe('256')
      await field('每次上传总量（MB）').setValue('128')
      await migrationDisabled(true)
      await click('上传限制')
      await field('单个文件大小（MB）').setValue('64')
      await click('网络')
      await field('本机 IP 地址').setValue('127.0.0.1')
      await migrationDisabled(true)
      await click('网络')
      await field('本机 IP 地址').setValue(` ${state.settings.host} `)
      await migrationDisabled(false)
      await click('迁移数据')
      expect(button('复制并迁移', dialog('迁移数据')).exists()).toBe(true)
      expect(requests('storage')).toHaveLength(1)
      expect(requests('save')).toHaveLength(0)
    })

    it('访问方式、访客消息和新密码分别保护草稿；切回原配置可解除限制', async () => {
      state.settings.access = 'password'
      await openDesk()
      await click('设置')
      await click('访问方式')
      await field('访问密码').setValue('new-password')
      await migrationDisabled(true)
      await click('访问方式')
      expect(field('访问密码').element.value).toBe('new-password')
      await field('访问密码').setValue('')
      await migrationDisabled(false)
      await click('访问方式')
      await press(toggle('允许访客发送消息'))
      await migrationDisabled(true)
      await click('访问方式')
      await press(toggle('允许访客发送消息'))
      await migrationDisabled(false)
      await click('访问方式')
      await press(radio('无需密码'))
      await migrationDisabled(true)
      await click('访问方式')
      await press(radio('账号登录'))
      await migrationDisabled(true)
      await click('访问方式')
      await press(radio('访问密码'))
      await migrationDisabled(false)
    })

    it('账号策略、账号名和密码以实际保存的值为准，访客密码清空不算修改', async () => {
      state.settings = { ...server, registrationEnabled: true, remoteAdmin: true, totpConfigured: true }
      state.adminConfigured = state.guestEnabled = true
      await openDesk()
      await click('设置')
      await migrationDisabled(false)
      for (const name of ['允许注册', '新账号需要审批', '允许浏览器登录管理员账号', '允许使用动态验证码', '允许访客访问']) {
        await click('访问方式')
        await press(toggle(name))
        await migrationDisabled(true)
        await click('访问方式')
        await press(toggle(name))
        await migrationDisabled(false)
      }
      for (const name of ['管理员账号', '管理员密码', '访客密码']) {
        await click('访问方式')
        await field(name).setValue('changed')
        await migrationDisabled(true)
        await click('访问方式')
        await field(name).setValue(name === '管理员账号' ? ` ${server.username} ` : '')
        await migrationDisabled(false)
      }
    })

    it('默认端口、系统即时开关与外部轮询不算修改；自动选网忽略隐藏的手动地址', async () => {
      state.settings.port = 0
      await openDesk()
      await click('设置')
      expect(field('端口').element.value).toBe('17878')
      await migrationDisabled(false)
      await click('系统')
      await press(toggle('登录系统时打开文件传输台'))
      expect(requests('autostart')).toHaveLength(1)
      state.settings.port = 18080
      state.settings.visitorChat = true
      await poll()
      await migrationDisabled(false)
      await click('网络')
      await press(toggle('自动选择网络'))
      await migrationDisabled(true)
      await click('网络')
      await field('本机 IP 地址').setValue('127.0.0.1')
      await press(toggle('自动选择网络'))
      await migrationDisabled(false)
    })

    it('共享中保留停止提示，启动参数指定位置时不显示迁移按钮', async () => {
      state.running = true
      await openDesk()
      await click('设置')
      await click('数据位置')
      expect(button('迁移数据').element.disabled).toBe(true)
      expect(dialog('设置').text()).toContain('请先停止共享，再迁移数据。')
      wrapper.unmount()
      storage.fixed = true
      state.running = false
      await openDesk()
      await click('设置')
      await click('数据位置')
      expect(dialog('设置').text()).toContain('数据位置已由启动参数指定。')
      expect(dialog('设置').text()).not.toContain('迁移数据')
    })
  })

  it('已选数据位置即使有既有数据也不重复询问；无需密码一键启动，只生成主地址二维码', async () => {
    storage.existing = true
    await openDesk()
    expect(requests('storage').map(call => call.request.method)).toEqual(['GET'])
    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(toDataURL).not.toHaveBeenCalled()
    await click('开启共享')
    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(requests('start')).toHaveLength(1)
    expect(requests('save')).toHaveLength(0)
    expect(wrapper.get(address).text()).toBe(origin)
    expect(wrapper.get(mainQR).attributes('src')).toBe('data:image/png;base64,qr')
    expect(toDataURL).toHaveBeenCalledWith(origin, expect.objectContaining({ margin: 4 }))
    await poll()
    expect(requests('link')).toHaveLength(0)
    await click('停止共享')
    expect(requests('stop')).toHaveLength(1)
    expect(requests('stop-now')).toHaveLength(0)
    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(wrapper.find(mainQR).exists()).toBe(false)
    expect(wrapper.find(address).exists()).toBe(false)
  })

  it('在设置中手动指定网络并改为访问密码 1234；保存不会自行启动或签发', async () => {
    state.settings.host = '127.0.0.1'
    const original = state.settings
    await openDesk()
    await click('设置')
    dialog('设置')
    await press(toggle('自动选择网络'))
    await field('本机 IP 地址').setValue('192.168.1.9')
    await field('端口').setValue('17878')
    await click('访问方式')
    expect(wrapper.find('input[type="password"]').exists()).toBe(false)
    await press(radio('访问密码'))
    await field('访问密码').setValue('1234')
    await click('保存设置')
    expect(payload('save')).toEqual({ ...original, access: 'password', accessPassword: '1234', autoHost: false, host: '192.168.1.9' })
    expect(requests('start')).toHaveLength(0)
    expect(wrapper.html()).not.toContain('1234')
    await click('开启共享')
    expect(wrapper.get(address).text()).toBe(origin)
    expect(requests('start')).toHaveLength(1)
    expect(requests('link')).toHaveLength(0)
  })

  it('共享中改为访问密码，等待保存及状态回读才恢复操作；切回无需密码不夹带旧密码', async () => {
    await openDesk()
    await click('开启共享')
    await click('设置')
    await click('访问方式')
    expect(radio('无需密码').element.checked).toBe(true)
    await press(radio('访问密码'))
    await field('访问密码').setValue('1234')
    const saved = holdRequest('save')
    const before = requests('state').length
    await click('保存设置')
    expect(payload('save')).toEqual({ ...state.settings, access: 'password', accessPassword: '1234' })
    expect(dialog('设置').get<HTMLButtonElement>('button[type="submit"]').element.disabled).toBe(true)
    await poll()
    expect(requests('state')).toHaveLength(before)
    expect(requests('save')).toHaveLength(1)
    const refreshed = holdRequest('state')
    saved(Response.json({ ok: true }))
    await flushPromises()
    expect(requests('state')).toHaveLength(before + 1)
    expect(button('设置').element.disabled).toBe(true)
    expect(button('生成下载链接', row('notes.txt')).element.disabled).toBe(true)
    state.settings.access = 'password'
    state.managementId = 'generation-2'
    refreshed(Response.json(state))
    delete delayed.state
    delete delayed.save
    await flushPromises()
    await click('设置')
    await click('访问方式')
    expect(radio('访问密码').element.checked).toBe(true)
    expect(field('访问密码').element.value).toBe('')
    await field('访问密码').setValue('discard-me')
    await press(radio('无需密码'))
    expect(wrapper.find('input[type="password"]').exists()).toBe(false)
    expect(dialog('设置').text()).toContain('保存后，访客无需密码即可访问。')
    const expected = { ...state.settings, access: 'open' }
    await click('保存设置')
    expect(payload('save', 1)).toEqual(expected)
    expect(requests('start')).toHaveLength(1)
    expect(requests('link')).toHaveLength(0)
  })

  it('切换账号配置的响应返回前不可保存；失败不覆盖原共享列表或提交跨域凭证', async () => {
    const finish = holdRequest('profile?mode=server')
    await openDesk()
    await click('设置')
    await click('访问方式')
    await press(radio('账号登录'))
    expect(button('保存设置').element.disabled).toBe(true)
    await dialog('设置').get('form').trigger('submit')
    expect(requests('save')).toHaveLength(0)
    finish(Response.json({ error: '读取账号配置失败' }, { status: 409 }))
    await flushPromises()
    expect(dialog('设置').get('[role="alert"]').text()).toContain('读取账号配置失败')
    expect(radio('无需密码').element.checked).toBe(true)
    expect(radio('账号登录').element.checked).toBe(false)
    await click('取消')
    expect(row('notes.txt').exists()).toBe(true)
    expect(requests('save')).toHaveLength(0)
  })

  it('更改访客访问保留其余访问开关和版本；迟到的旧状态不能覆盖保存后的配置', async () => {
    state.settings = {
      ...server, revision: 'v1', registrationEnabled: true, registrationApprovalRequired: true,
      remoteAdmin: false, totpEnabled: true, totpConfigured: true,
    }
    state.adminConfigured = true
    const original = state.settings
    await openDesk()
    await click('设置')
    await click('访问方式')
    await press(toggle('允许访客访问'))
    await field('访客密码').setValue('1234')
    const oldResponse = Response.json(state)
    const stale = holdRequest('state')
    await poll()
    expect(requests('state')).toHaveLength(2)
    delete delayed.state
    afterSave = () => { state.settings.revision = 'v2' }
    await click('保存设置')
    expect(payload('save')).toEqual({ ...original, guestPassword: '1234' })
    expect(requests('state')).toHaveLength(3)
    stale(oldResponse)
    await flushPromises()
    await click('设置')
    await click('访问方式')
    expect(toggle('允许访客访问').element.checked).toBe(true)
    expect(field('访客密码').element.value).toBe('')
    await press(toggle('允许访客访问'))
    await click('保存设置')
    expect(payload('save', 1)).toEqual({ ...original, revision: 'v2', disableGuest: true })
  })

  it('账号登录按注册状态显示审批开关；启用、回读和关闭各项访问权限不修改密码', async () => {
    state.settings = { ...server, totpConfigured: true }
    state.adminConfigured = true
    await openDesk()
    await click('设置')
    await click('访问方式')
    expect(switchNames()).not.toContain('允许访客发送消息')
    expect(switchNames()).not.toContain('新账号需要审批')
    const switches = ['允许注册', '新账号需要审批', '允许浏览器登录管理员账号', '允许使用动态验证码']
    for (const name of switches) {
      expect(toggle(name).element.checked).toBe(false)
      await press(toggle(name))
    }
    expect(requests('save')).toHaveLength(0)
    await click('保存设置')
    expect(payload('save')).toEqual({
      ...server, registrationEnabled: true, registrationApprovalRequired: true,
      remoteAdmin: true, totpEnabled: true, totpConfigured: true,
    })
    await click('设置')
    await click('访问方式')
    for (const name of [...switches].reverse()) {
      expect(toggle(name).element.checked).toBe(true)
      await press(toggle(name))
    }
    expect(switchNames()).not.toContain('新账号需要审批')
    await click('保存设置')
    expect(payload('save', 1)).toEqual({ ...server, totpConfigured: true })
    expect(requests('start')).toHaveLength(0)
  })

  it('没有密钥时也显示动态验证码开关；允许浏览器登录管理员账号不隐式开启其他权限', async () => {
    state.settings = server
    state.adminConfigured = true
    await openDesk()
    await click('设置')
    await click('访问方式')
    await press(toggle('允许浏览器登录管理员账号'))
    expect(field('管理员账号').element.value).toBe(server.username)
    expect(field('管理员密码').element.value).toBe('')
    expect(toggle('允许使用动态验证码').element.checked).toBe(false)
    expect(requests('totp-setup')).toHaveLength(0)
    await click('保存设置')
    expect(payload('save')).toEqual({ ...server, remoteAdmin: true })
  })

  it('不开放管理员登录也能扫码或手动绑定；仅在首次绑定时提交密钥和六位动态码', async () => {
    state.settings = server
    await openDesk()
    await click('设置')
    await click('访问方式')
    await press(toggle('允许使用动态验证码'))
    expectAdminFieldsHidden()
    const setup = requests('totp-setup')[0].request
    expect(setup.method).toBe('POST')
    expect(payload('totp-setup')).toEqual({})
    expect(new Headers(setup.headers).get('Authorization')).toBe('Bearer session-for-tab')
    expect(toDataURL).toHaveBeenCalledWith(totpSetup.uri, expect.any(Object))
    expect(dialog('设置').get(totpQR).attributes('src')).toMatch(/^data:image/)
    await click('手动输入密钥')
    expect(field('验证器密钥').element.value).toBe(totpSetup.secret)
    await field('动态验证码').setValue('12345a')
    await click('保存设置')
    expect(requests('save')).toHaveLength(0)
    expect(document.activeElement).toBe(field('动态验证码').element)
    expect(field('动态验证码').attributes('aria-invalid')).toBe('true')
    await field('动态验证码').setValue('012345')
    await click('保存设置')
    expect(payload('save')).toEqual({ ...server, totpEnabled: true, totpSecret: totpSetup.secret, totpCode: '012345' })
    for (const enabled of [false, true]) {
      await click('设置')
      await click('访问方式')
      expect(toggle('允许使用动态验证码').element.checked).toBe(!enabled)
      await press(toggle('允许使用动态验证码'))
      expect(wrapper.find(totpQR).exists()).toBe(false)
      await click('保存设置')
      expect(payload('save', enabled ? 2 : 1)).toEqual({ ...server, totpConfigured: true, totpEnabled: enabled })
    }
    expect(requests('totp-setup')).toHaveLength(1)
  })

  it('更换验证器时可取消；迟到的密钥不能覆盖新绑定，保存错误不能泄露验证码或密钥', async () => {
    state.settings = { ...server, totpConfigured: true, totpEnabled: true }
    await openDesk()
    await click('设置')
    await click('访问方式')
    const finish = holdRequest('totp-setup')
    await click('更换验证器')
    expect(button('保存设置').element.disabled).toBe(true)
    await click('取消更换')
    expect(requests('totp-setup')[0].request.signal?.aborted).toBe(true)
    expect(button('保存设置').element.disabled).toBe(false)
    delete delayed['totp-setup']
    await click('更换验证器')
    await click('数据位置')
    expect(button('迁移数据').element.disabled).toBe(true)
    await click('访问方式')
    await click('手动输入密钥')
    finish(Response.json({ secret: 'STALE', uri: 'otpauth://totp/Desk?secret=STALE' }))
    await flushPromises()
    expect(field('验证器密钥').element.value).toBe(totpSetup.secret)
    await field('动态验证码').setValue('123456')
    for (const secret of [totpSetup.secret, '123456']) {
      saveError = `拒绝保存 ${secret}`
      await click('保存设置')
      expect(dialog('设置').get('[role="alert"]').text()).not.toContain(secret)
    }
    saveError = ''
    await click('保存设置')
    expect(payload('save', 2)).toEqual({ ...server, totpConfigured: true, totpEnabled: true, totpSecret: totpSetup.secret, totpCode: '123456' })
  })

  it('绑定失败可重试，二维码生成失败可手动绑定，关闭开关后不提交绑定信息', async () => {
    state.settings = server
    await openDesk()
    await click('设置')
    await click('访问方式')
    delayed['totp-setup'] = Promise.resolve(Response.json({ error: '失败' }, { status: 409 }))
    await press(toggle('允许使用动态验证码'))
    expect(button('保存设置').element.disabled).toBe(true)
    delete delayed['totp-setup']
    vi.mocked(toDataURL).mockRejectedValueOnce(new Error('QR failed'))
    await click('重试')
    expect(field('验证器密钥').element.value).toBe(totpSetup.secret)
    await field('动态验证码').setValue('123456')
    await press(toggle('允许使用动态验证码'))
    expect(wrapper.find('#hd-totp-secret').exists()).toBe(false)
    await click('保存设置')
    expect(payload('save')).toEqual(server)
  })

  it.each(['open', 'password'] as const)('%s 访问方式可以单独启停访客消息，不能更改账号权限或重置密码', async access => {
    const original = { ...state.settings, access, visitorChat: false }
    state.settings = original
    await openDesk()
    await click('设置')
    await click('访问方式')
    for (const name of ['允许注册', '新账号需要审批', '允许浏览器登录管理员账号', '允许使用动态验证码', '允许访客访问']) {
      expect(switchNames()).not.toContain(name)
    }
    expect(toggle('允许访客发送消息').element.checked).toBe(false)
    await press(toggle('允许访客发送消息'))
    expect(requests('save')).toHaveLength(0)
    await click('保存设置')
    expect(payload('save')).toEqual({ ...original, visitorChat: true })
    await click('设置')
    await click('访问方式')
    expect(toggle('允许访客发送消息').element.checked).toBe(true)
    await press(toggle('允许访客发送消息'))
    await click('保存设置')
    expect(payload('save', 1)).toEqual(original)
  })

  it('未保存的访客消息开关不能带入账号配置，账号开关以异步返回的配置为准', async () => {
    const quick = { ...state.settings, visitorChat: false }
    state.settings = quick
    state.adminConfigured = true
    const finish = holdRequest('profile?mode=server')
    await openDesk()
    await click('设置')
    await click('访问方式')
    await press(toggle('允许访客发送消息'))
    await press(radio('账号登录'))
    expect(button('保存设置').element.disabled).toBe(true)
    const accounts = { ...server, registrationEnabled: true, registrationApprovalRequired: true, remoteAdmin: true }
    finish(Response.json(accounts))
    await flushPromises()
    expect(switchNames()).not.toContain('允许访客发送消息')
    expect(toggle('允许注册').element.checked).toBe(true)
    expect(toggle('新账号需要审批').element.checked).toBe(true)
    expect(toggle('允许浏览器登录管理员账号').element.checked).toBe(true)
    await click('保存设置')
    expect(payload('save')).toEqual(accounts)
  })

  it('设置打开后其他窗口已提交新版本，不能把旧访问方式覆盖到新配置上', async () => {
    state.settings.revision = 'v1'
    await openDesk()
    await click('设置')
    await click('访问方式')
    await press(radio('访问密码'))
    await field('访问密码').setValue('1234')
    state.settings.revision = 'v2'
    state.settings.resources[1].disabled = true
    await poll()
    await click('保存设置')
    expect(dialog('设置').get('[role="alert"]').text()).toContain('设置已更改')
    expect(requests('save')).toHaveLength(0)
    await click('取消')
    expect(resourceSwitch('notes.txt').element.checked).toBe(false)
  })

  it('确认退出后即使缓存传输数为零也撤下二维码，保留会话和可重新打开的传输列表', async () => {
    const finishQuit = holdRequest('quit')
    const finishCancel = holdRequest('cancel')
    await openDesk()
    await click('开启共享')
    expect(wrapper.find(mainQR).exists()).toBe(true)
    expect(state.active).toBe(0)
    await confirmQuit()
    expect(requests('quit')).toHaveLength(1)
    expect(wrapper.find(mainQR).exists()).toBe(false)
    expect(wrapper.find(address).exists()).toBe(false)
    expect(button('生成收件链接', row('收件箱')).element.disabled).toBe(true)
    expect(dialog('传输').get('[data-testid="host-draining"][role="status"]').text()).toContain('正在等待传输完成')
    expect(dialog('传输').get(transfer).text()).toContain('a.txt')
    expect(wrapper.text()).not.toContain('程序已退出')
    expect(sessionStorage.length).toBe(1)
    await wrapper.get('dialog').trigger('cancel')
    await flushPromises()
    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(document.activeElement).toBe(button('传输').element)
    await click('传输')
    await click('取消此项传输')
    expect(requests('cancel')).toHaveLength(0)
    await click('确认取消', dialog('取消传输？'))
    expect(payload('cancel')).toEqual({ id: 't' })
    expect(new Headers(requests('cancel')[0].request.headers).get('Authorization')).toBe('Bearer session-for-tab')
    expect(button('确认取消', dialog('取消传输？')).element.disabled).toBe(true)
    expect(sessionStorage.length).toBe(1)
    finishCancel(Response.json({ ok: true }))
    await flushPromises()
    expect(requests('cancel')).toHaveLength(1)
    await click('关闭', dialog('传输'))
    expect(wrapper.find('dialog').exists()).toBe(false)
    const count = requests('transfers').length
    await vi.advanceTimersByTimeAsync(6100)
    expect(requests('transfers')).toHaveLength(count)
    expect(sessionStorage.length).toBe(1)
    expect(wrapper.text()).not.toContain('程序已退出')
    await click('传输')
    finishQuit(Response.json({ ok: true }))
    await flushPromises()
    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(wrapper.text()).toContain('程序已退出')
    expect(sessionStorage.length).toBe(0)
  })

  it('退出回执丢失后按已确认的退出进度保留传输操作，单项取消和强停均不重复退出', async () => {
    const loseQuit = holdRequest('quit')
    state.running = true
    state.active = 2
    transfers.push({ id: 'd', direction: 'download', fileName: 'b.txt', bytes: 2, total: 8, cancellable: false })
    await openDesk()
    await confirmQuit()
    Object.assign(state, { running: false, stopping: true, exiting: true, waitingForTransfers: true })
    loseQuit(Promise.reject(new TypeError('offline')))
    await flushPromises()

    const panel = dialog('传输')
    expect(panel.get('[data-testid="host-draining"]').text()).toBe('正在等待传输完成')
    expect(button('立即停止并退出', panel).element.disabled).toBe(false)
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    await click('取消此项传输', panel)
    transfers.shift()
    state.active = 1
    await click('确认取消', dialog('取消传输？'))
    expect(payload('cancel')).toEqual({ id: 't' })
    expect(panel.get(transfer).text()).toContain('b.txt')
    await click('关闭', panel)
    expect(wrapper.get('[data-testid="host-draining"]').text()).toBe('正在等待传输完成')
    expect(wrapper.get('.hd-status').text()).toBe('正在退出')
    expect(button('退出程序').element.disabled).toBe(true)
    expect(button('设置').element.disabled).toBe(true)
    expect(wrapper.find(mainQR).exists()).toBe(false)

    const stopNow = holdRequest('stop-now')
    await click('立即停止并退出')
    expect(button('立即停止并退出').element.disabled).toBe(true)
    await click('查看传输')
    stopNow(Response.json({ ok: true }))
    await flushPromises()
    expect(dialog('传输').get('[data-testid="host-draining"]').text()).toBe('正在停止共享')
    expect(button('立即停止并退出', dialog('传输')).element.disabled).toBe(true)
    Object.assign(state, { stopping: false, active: 0, waitingForTransfers: false })
    transfers = []
    await poll()
    await click('关闭', dialog('传输'))
    expect(wrapper.text()).not.toMatch(/开启共享|程序已退出|无法连接本机程序/)
    expect(button('退出程序').element.disabled).toBe(true)
    expect(requests('stop-now')).toHaveLength(1)
    expect(requests('quit')).toHaveLength(1)
    expect(sessionStorage.length).toBe(1)
  })

  it('重新打开已在退出的主控，强停断线后依据新快照允许手动重试', async () => {
    Object.assign(state, { stopping: true, active: 1, exiting: true, waitingForTransfers: true })
    await openDesk()
    const loseStop = holdRequest('stop-now')
    await click('查看传输')
    await click('立即停止并退出', dialog('传输'))
    loseStop(Promise.reject(new TypeError('offline')))
    await flushPromises()
    expect(dialog('传输').get('[role="alert"]').text()).toBe('无法确认停止请求是否生效，请重试。')
    expect(dialog('传输').get('[data-testid="host-draining"]').text()).toBe('正在等待传输完成')
    await click('关闭', dialog('传输'))
    expect(requests('stop-now')).toHaveLength(1)
    delete delayed['stop-now']
    await click('立即停止并退出')
    expect(requests('stop-now')).toHaveLength(2)
    expect(requests('quit')).toHaveLength(0)
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(wrapper.get('.hd-main-action').text()).toBe('查看传输')
  })

  it('退出和状态回读都断线不宣告退出，重连后仍运行时可重新确认退出', async () => {
    state.running = true
    const loseQuit = holdRequest('quit')
    await openDesk()
    await confirmQuit()
    const loseRead = holdRequest('state')
    loseQuit(Promise.reject(new TypeError('offline')))
    await flushPromises()
    loseRead(Promise.reject(new TypeError('offline')))
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toContain('无法连接本机程序')
    expect(wrapper.text()).not.toContain('程序已退出')
    expect(button('退出程序').element.disabled).toBe(true)
    expect(sessionStorage.length).toBe(1)
    delete delayed.state
    await click('重试')
    expect(wrapper.get('[role="alert"]').text()).toBe('无法确认退出请求是否生效，请重试。')
    expect(wrapper.find('[data-testid="host-draining"]').exists()).toBe(false)
    expect(button('停止共享').attributes('aria-disabled')).toBe('false')
    expect(requests('quit')).toHaveLength(1)
    delete delayed.quit
    await confirmQuit()
    expect(requests('quit')).toHaveLength(2)
    expect(wrapper.text()).toContain('程序已退出')
  })

  it.each([false, true])('退出时改为立即停止，重新打开面板不再提示等待；新服务退出仍正常等待（已有等待快照：%s）', async stopping => {
    const finishQuit = holdRequest('quit')
    const finishStop = holdRequest('stop-now')
    state.running = !stopping
    state.stopping = stopping
    state.waitingForTransfers = stopping
    state.active = 1
    await openDesk()
    await confirmQuit()
    expect(dialog('传输').get('[data-testid="host-draining"]').text()).toBe('正在等待传输完成')
    expect(button('立即停止并退出', dialog('传输')).element.disabled).toBe(false)
    await click('立即停止并退出', dialog('传输'))
    expect(wrapper.get('.hd-access h3').text()).toBe('正在停止共享')
    expect(dialog('传输').get('[data-testid="host-draining"]').text()).toBe('正在停止共享')
    expect(button('立即停止并退出', dialog('传输')).element.disabled).toBe(true)
    expect(button('取消此项传输', dialog('传输')).element.disabled).toBe(false)
    finishStop(Response.json({ ok: true }))
    await flushPromises()
    await click('关闭', dialog('传输'))
    expect(wrapper.get('[data-testid="host-draining"]').text()).toBe('正在停止共享')
    expect(button('立即停止并退出').element.disabled).toBe(true)
    await click('传输')
    expect(button('立即停止并退出', dialog('传输')).element.disabled).toBe(true)
    expect(wrapper.text()).not.toContain('正在等待传输完成')
    expect(requests('stop-now')).toHaveLength(1)
    expect(requests('quit')).toHaveLength(1)

    state.running = true
    state.stopping = false
    state.waitingForTransfers = false
    state.managementId = 'generation-2'
    finishQuit(Response.json({ error: '退出失败。' }, { status: 500 }))
    await flushPromises()
    const finishNextQuit = holdRequest('quit')
    await confirmQuit()
    expect(dialog('传输').get('[data-testid="host-draining"]').text()).toBe('正在等待传输完成')
    expect(button('立即停止并退出', dialog('传输')).element.disabled).toBe(false)
    finishNextQuit(Response.json({ ok: true }))
    await flushPromises()
  })

  it('退出中强停未送达，没有新快照时保留错误和手动重试入口，不推断仍在等待', async () => {
    const finishQuit = holdRequest('quit')
    const failStop = holdRequest('stop-now')
    state.running = true
    state.active = 1
    await openDesk()
    await confirmQuit()
    const reads = requests('state').length
    await click('立即停止并退出', dialog('传输'))
    await click('关闭', dialog('传输'))
    expect(button('立即停止并退出').element.disabled).toBe(true)
    await click('传输')
    expect(button('立即停止并退出', dialog('传输')).element.disabled).toBe(true)
    expect(requests('stop-now')).toHaveLength(1)
    failStop(Promise.reject(new TypeError('offline')))
    await flushPromises()
    await poll()
    expect(requests('state')).toHaveLength(reads)
    expect(requests('stop-now')).toHaveLength(1)
    expect(dialog('传输').get('[data-testid="host-draining"]').text()).toBe('暂时无法确认停止进度')
    expect(dialog('传输').get('[role="alert"]').text()).toBe('无法确认停止请求是否生效，请重试。')
    expect(button('立即停止并退出', dialog('传输')).element.disabled).toBe(false)
    await click('关闭', dialog('传输'))
    expect(wrapper.get('[data-testid="host-draining"]').text()).toBe('暂时无法确认停止进度')
    expect(wrapper.get('.hd-access h3').text()).toBe('暂时无法确认停止进度')
    expect(wrapper.get('[role="alert"]').text()).toBe('无法确认停止请求是否生效，请重试。')
    expect(button('立即停止并退出').element.disabled).toBe(false)
    await click('传输')
    expect(dialog('传输').get('[role="alert"]').text()).toBe('无法确认停止请求是否生效，请重试。')
    const retry = holdRequest('stop-now')
    await click('立即停止并退出', dialog('传输'))
    expect(requests('stop-now')).toHaveLength(2)
    expect(requests('quit')).toHaveLength(1)
    expect(dialog('传输').find('[role="alert"]').exists()).toBe(false)
    expect(dialog('传输').get('[data-testid="host-draining"]').text()).toBe('正在停止共享')
    expect(button('立即停止并退出', dialog('传输')).element.disabled).toBe(true)
    retry(Response.json({ ok: true }))
    await flushPromises()
    expect(dialog('传输').get('[data-testid="host-draining"]').text()).toBe('正在停止共享')
    expect(button('立即停止并退出', dialog('传输')).element.disabled).toBe(true)
    finishQuit(Response.json({ ok: true }))
    await flushPromises()
  })

  it('退出中强停已执行但回复丢失，旧等待快照和空传输列表都不能代替退出确认', async () => {
    state.stopping = true
    state.waitingForTransfers = true
    state.active = 1
    const finishQuit = holdRequest('quit')
    const loseReply = holdRequest('stop-now')
    await openDesk()
    await confirmQuit()
    await click('立即停止并退出', dialog('传输'))
    state.waitingForTransfers = false
    state.active = 0
    transfers = []
    loseReply(Promise.reject(new TypeError('offline')))
    await flushPromises()
    await poll()
    expect(dialog('传输').find(transfer).exists()).toBe(false)
    expect(dialog('传输').get('[data-testid="host-draining"]').text()).toBe('暂时无法确认停止进度')
    expect(dialog('传输').get('[role="alert"]').text()).toBe('无法确认停止请求是否生效，请重试。')
    expect(wrapper.text()).not.toMatch(/正在等待传输完成|程序已退出|无法连接本机程序/)
    expect(button('立即停止并退出', dialog('传输')).element.disabled).toBe(false)
    expect(requests('stop-now')).toHaveLength(1)
    finishQuit(Response.json({ ok: true }))
    await flushPromises()
    expect(wrapper.text()).toContain('程序已退出')
    expect(wrapper.text()).not.toContain('暂时无法确认停止进度')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  })

  it('退出中强停遭明确拒绝时保留原因，不自动重发', async () => {
    state.running = true
    state.active = 1
    const finishQuit = holdRequest('quit')
    delayed['stop-now'] = Promise.resolve(Response.json({ error: '服务正在切换。' }, { status: 409 }))
    await openDesk()
    await confirmQuit()
    await click('立即停止并退出', dialog('传输'))
    await poll()
    expect(dialog('传输').get('[role="alert"]').text()).toBe('服务正在切换。')
    expect(button('立即停止并退出', dialog('传输')).element.disabled).toBe(false)
    expect(requests('stop-now')).toHaveLength(1)
    finishQuit(Response.json({ ok: true }))
    await flushPromises()
  })

  it('退出中强停发现会话失效，不再提示重试或把迟到的退出响应当成成功', async () => {
    state.running = true
    state.active = 1
    const finishQuit = holdRequest('quit')
    delayed['stop-now'] = Promise.resolve(new Response(null, { status: 401 }))
    await openDesk()
    await confirmQuit()
    await click('立即停止并退出', dialog('传输'))
    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(sessionStorage.length).toBe(0)
    finishQuit(Response.json({ ok: true }))
    await flushPromises()
    expect(wrapper.text()).toContain('重新打开控制中心')
    expect(wrapper.text()).not.toMatch(/无法确认停止请求|程序已退出/)
    expect(requests('stop-now')).toHaveLength(1)
  })

  it('上一轮退出中的强停迟报失败，不覆盖新服务的强停或提前放开重试', async () => {
    const oldQuit = holdRequest('quit')
    const oldStop = holdRequest('stop-now')
    state.running = true
    state.active = 1
    await openDesk()
    await confirmQuit()
    await click('立即停止并退出', dialog('传输'))
    state.managementId = 'generation-2'
    oldQuit(Promise.reject(new TypeError('offline')))
    await flushPromises()

    const finishQuit = holdRequest('quit')
    const finishStop = holdRequest('stop-now')
    await confirmQuit()
    expect(dialog('传输').get('[data-testid="host-draining"]').text()).toBe('正在等待传输完成')
    await click('立即停止并退出', dialog('传输'))
    expect(requests('stop-now')).toHaveLength(2)
    oldStop(Promise.reject(new TypeError('offline')))
    await flushPromises()
    expect(dialog('传输').find('[role="alert"]').exists()).toBe(false)
    expect(dialog('传输').get('[data-testid="host-draining"]').text()).toBe('正在停止共享')
    expect(button('立即停止并退出', dialog('传输')).element.disabled).toBe(true)
    expect(requests('stop-now')).toHaveLength(2)
    finishStop(Response.json({ ok: true }))
    finishQuit(Response.json({ ok: true }))
    await flushPromises()
  })

  it('账号登录时退出等待期间禁用管理入口，退出失败后刷新状态并恢复操作', async () => {
    const finishQuit = holdRequest('quit')
    state.settings = server
    state.running = true
    state.active = 1
    await openDesk()
    expect(wrapper.get(address).text()).toBe(origin)
    expect(button('账号').element.disabled).toBe(false)
    await confirmQuit()
    expect(wrapper.findAll('button').some(b => nameOf(b.element) === '账号' && !b.element.disabled)).toBe(false)
    expect(wrapper.find(mainQR).exists()).toBe(false)
    await vi.advanceTimersByTimeAsync(2100)
    expect(requests('transfers')).toHaveLength(2)
    state.active = 2
    finishQuit(Response.json({ error: '退出失败，请重试。' }, { status: 500 }))
    await flushPromises()
    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(wrapper.get('[role="alert"]').text()).toContain('退出失败，请重试。')
    expect(wrapper.text()).not.toContain('程序已退出')
    expect(wrapper.get(address).text()).toBe(origin)
    expect(requests('state')).toHaveLength(2)
    expect(button('停止共享').element.disabled).toBe(false)
    expect(button('账号').element.disabled).toBe(false)
    expect(sessionStorage.length).toBe(1)
    delete delayed.quit
    await confirmQuit()
    expect(wrapper.text()).toContain('程序已退出')
  })

  it('退出失败后不恢复旧的临时链接，允许重新生成', async () => {
    const finishQuit = holdRequest('quit')
    await openDesk()
    await click('开启共享')
    await issue('收件箱', '收件')
    expect(wrapper.find(linkQR).exists()).toBe(true)
    await click('关闭')
    await confirmQuit()
    await wrapper.get('dialog').trigger('cancel')
    finishQuit(Response.json({ error: '程序仍在运行。' }, { status: 409 }))
    await flushPromises()
    expectNoTemporaryLink()
    expect(requests('link')).toHaveLength(1)
    await openLink('收件箱', '收件')
    expectNoTemporaryLink()
    await click('生成链接')
    expect(requests('link')).toHaveLength(2)
    expect(wrapper.find(linkQR).exists()).toBe(true)
  })

  it('只为明确选中的行签发一次，保留主二维码和焦点，切换目标不复用旧链接', async () => {
    await openDesk()
    await click('开启共享')
    const trigger = button('生成下载链接', row('notes.txt'))
    await openLink('notes.txt', '下载')
    await field('有效期（分钟）').setValue('15')
    await field('可用次数').setValue('3')
    expect(requests('link')).toHaveLength(0)
    await click('生成链接')
    expectLink(state.settings.resources[1])
    expect(payload('link')).toMatchObject({ ttlMinutes: 15, maxUses: 3 })
    expect(field('临时链接').element.readOnly).toBe(true)
    expect(field('临时链接').element.value).toBe(`${origin}/share/share-token`)
    expect(wrapper.find('img[alt="临时下载二维码"]').exists()).toBe(true)
    expect(wrapper.get(address).text()).toBe(origin)
    expect(wrapper.find(mainQR).exists()).toBe(true)
    expect(toDataURL).toHaveBeenCalledWith(`${origin}/share/share-token`, expect.objectContaining({ margin: 4 }))
    await poll()
    expect(requests('link')).toHaveLength(1)
    await click('关闭')
    expect(document.activeElement).toBe(trigger.element)
    await openLink('收件箱', '收件')
    expectNoTemporaryLink()
    await click('生成链接')
    expectLink(state.settings.resources[0], 1)
    expect(wrapper.find('img[alt="临时收件二维码"]').exists()).toBe(true)
  })

  it('临时链接仅显示一次，剪贴板拒绝后可手动复制并重试', async () => {
    const copy = vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error('denied')).mockResolvedValueOnce(undefined)
    try {
      await openDesk()
      await click('开启共享')
      await openLink('notes.txt', '下载')
      await click('生成链接')
      const panel = dialog('临时下载链接')
      expect(panel.text()).toContain('请在关闭前复制链接')
      await click('复制链接', panel)
      expect(panel.get('[role="alert"]').text()).toContain('请手动复制链接')
      expect(document.activeElement).toBe(field('临时链接').element)
      await click('复制链接', panel)
      expect(panel.find('[role="alert"]').exists()).toBe(false)
      expect(panel.text()).toContain('已复制')
      expect(requests('link')).toHaveLength(1)
    } finally { copy.mockRestore() }
  })

  it('仅运行中有权限且未暂停的目录和文件分别提供收件和下载入口', async () => {
    const [folder, file] = state.settings.resources
    state.settings.resources.push(
      { ...folder, id: 'read-only', name: '只读目录', allowDownload: true, allowUpload: false },
      { ...folder, id: 'paused', name: '暂停目录', disabled: true },
      { ...file, id: 'hidden', name: '禁止下载', allowDownload: false },
      { ...file, id: 'paused-file', name: '暂停文件', disabled: true },
    )
    const actions = (name: string) => row(name).findAll('button').map(b => nameOf(b.element)).filter(label => label?.startsWith('生成'))
    await openDesk()
    expect(actions(folder.name)).toEqual([])
    expect(actions(file.name)).toEqual([])
    await click('开启共享')
    expect(actions(folder.name)).toEqual(['生成收件链接'])
    expect(actions(file.name)).toEqual(['生成下载链接'])
    for (const entry of state.settings.resources.slice(2)) expect(actions(entry.name)).toEqual([])
    expect(requests('link')).toHaveLength(0)
  })

  it('新建收件目录后立即启动，按服务端分配的 ID 发收件链接，绝不误发重排后的私人文件', async () => {
    await openDesk()
    await addDirectory('/home/drop')
    expect(selectedName()).toBe('drop')
    await click('开启共享')
    const directory = { ...state.settings.resources[0], name: 'drop', path: '/home/drop', id: 'new2' }
    expect(state.settings.resources.map(r => r.id)).toEqual(['inbox', 'new2', 'notes'])
    expect(selectedName()).toBe('drop')
    await issue('drop', '收件')
    expect(requests('link')).toHaveLength(1)
    expectLink(directory)
    expect(wrapper.find('img[alt="临时收件二维码"]').exists()).toBe(true)
  })

  it('单独保存后，轮询、移除前一行与再次启动都跟随选择，不跟随行号', async () => {
    await openDesk()
    await addDirectory('/home/drop')
    state.settings.resources.reverse()
    await poll()
    expect(selectedName()).toBe('drop')
    await click('移除', row('notes.txt'))
    state.settings.resources.reverse()
    await poll()
    await click('确认移除', dialog('移除共享内容？'))
    expect(selectedName()).toBe('drop')
    expect(state.settings.resources.map(r => r.id)).toEqual(['inbox', 'new2'])
    afterStart = () => state.settings.resources.reverse()
    await click('开启共享')
    expect(selectedName()).toBe('drop')
    await issue('drop', '收件')
    expectLink(state.settings.resources[0])
    state.settings.resources.reverse()
    await poll()
    expect(selectedName()).toBe('drop')
    expect(wrapper.find(linkQR).exists()).toBe(true)
    expect(requests('link')).toHaveLength(1)
  })

  it('编辑时列表重排仍修改原目标，选择跟随明确提交的新类型与权限', async () => {
    await openDesk()
    await click('编辑', row('收件箱'))
    state.settings.resources.reverse()
    await vi.advanceTimersByTimeAsync(3100)
    const replacement = { ...readOnlyFile('/home/new.txt'), id: 'inbox' }
    wrapper.getComponent(ResourceEditor).vm.$emit('apply', replacement)
    await flushPromises()
    expect(selectedName()).toBe('new.txt')
    await click('开启共享')
    expect(state.settings.resources.map(r => r.id)).toEqual(['notes', 'inbox'])
    await issue('new.txt', '下载')
    expectLink(replacement)
  })

  it('删除所选项后不默认改选其他文件，直到用户重新选择', async () => {
    await openDesk()
    await click('移除', row('收件箱'))
    await click('确认移除', dialog('移除共享内容？'))
    await click('开启共享')
    await poll()
    expect(selectedName()).toBeNull()
    expect(requests('link')).toHaveLength(0)
    await issue('notes.txt', '下载')
    expect(payload('link').id).toBe('notes')
  })

  it('暂停只提交目标行，保存失败保持原权限；成功后禁止编辑与签发，恢复后才重新开放', async () => {
    state.running = true
    state.settings.visitorChat = true
    await openDesk()
    const name = 'notes.txt'
    const [folder, file] = state.settings.resources
    const finish = holdRequest('save')
    await press(resourceSwitch(name))
    const confirm = dialog('暂停共享这项内容？')
    expect(confirm.text()).toContain(name)
    expect(confirm.text()).toContain('其他共享位置仍按原设置开放')
    expect(confirm.text()).toContain('所有访客需重新连接')
    expect(confirm.text()).toContain('访客消息会清空')
    expect(confirm.text()).toContain('所有临时链接将失效')
    expect(requests('save')).toHaveLength(0)
    await click('确认暂停', confirm)
    expect(payload('save').resources).toEqual([folder, { ...file, disabled: true }])
    expect(resourceSwitch(name).element.disabled).toBe(true)
    expect(button('生成下载链接', row(name)).element.disabled).toBe(true)
    expect(button('确认暂停').element.disabled).toBe(true)
    finish(Response.json({ error: '保存失败' }, { status: 409 }))
    delete delayed.save
    await flushPromises()
    expect(confirm.get('[role="alert"]').text()).toContain('保存失败')
    expect(resourceSwitch(name).element.checked).toBe(true)
    expect(button('生成下载链接', row(name)).element.disabled).toBe(false)
    afterSave = () => state.settings.resources.reverse()
    await click('确认暂停', confirm)
    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(resourceSwitch(name).element.checked).toBe(false)
    expect(row(name).findAll('button').map(b => nameOf(b.element))).not.toContain('编辑')
    expect(row(name).findAll('button').map(b => nameOf(b.element))).not.toContain('生成下载链接')
    await press(resourceSwitch(name))
    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(payload('save', 2).resources).toEqual([{ ...file, disabled: false }, folder])
    expect(resourceSwitch(name).element.checked).toBe(true)
    expect(button('生成下载链接', row(name)).element.disabled).toBe(false)
    expect(requests('link')).toHaveLength(0)
  })

  it('访问密码模式下取消暂停不会保存；确认时拒绝旧版本，关闭后显示最新内容', async () => {
    state.running = true
    state.settings = { ...state.settings, revision: 'v1', access: 'password', visitorChat: false }
    await openDesk()
    await press(resourceSwitch('收件箱'))
    const text = dialog('暂停共享这项内容？').text()
    expect(text).toContain('所有访客需重新连接')
    expect(text).toContain('所有临时链接将失效')
    expect(text).not.toContain('访客消息')
    await click('取消')
    expect(resourceSwitch('收件箱').element.checked).toBe(true)
    expect(requests('save')).toHaveLength(0)
    await press(resourceSwitch('收件箱'))
    state.settings.revision = 'v2'
    state.settings.resources[0].name = '新的收件箱'
    await poll()
    await click('确认暂停')
    expect(requests('save')).toHaveLength(0)
    expect(dialog('暂停共享这项内容？').get('[role="alert"]').text()).toContain('重新打开')
    await click('取消')
    expect(resourceSwitch('新的收件箱').element.checked).toBe(true)
  })

  it('访客仅在移除已发布项、修改路径或权限时提示重启，不给新增、改名或移除暂停项误报', async () => {
    state.running = true
    state.settings.visitorChat = true
    state.settings.resources[1].disabled = true
    await openDesk()
    await click('添加共享内容')
    expect(dialog('添加共享内容').text()).not.toContain('重启')
    await click('取消')
    await click('移除', row('notes.txt'))
    expect(dialog('移除共享内容？').text()).not.toMatch(/重启|失效|清空/)
    await click('取消')
    await click('移除', row('收件箱'))
    expect(dialog('移除共享内容？').text()).toContain('访客消息会清空，所有临时链接将失效')
    await click('取消')
    await click('编辑', row('收件箱'))
    const form = dialog('编辑共享内容')
    await field('显示名称').setValue('新名字')
    expect(form.text()).not.toContain('重启')
    await field('文件夹路径').setValue('/home/drop')
    expect(form.text()).toContain('所有访客需重新连接')
    await field('文件夹路径').setValue('/home/inbox')
    expect(form.text()).not.toContain('重启')
    await field('允许浏览和下载').setValue(true)
    expect(form.text()).toContain('访客消息会清空，所有临时链接将失效')
    await click('应用')
    expect(requests('save')).toHaveLength(1)
    expect(wrapper.find('dialog').exists()).toBe(false)
  })

  it('账号模式保存会重启服务，仅在撤销访问时提示这项内容的链接失效', async () => {
    state.running = true
    state.settings = server
    await openDesk()
    await click('编辑', row('server.txt'))
    const form = dialog('编辑共享内容')
    await field('显示名称').setValue('新名称')
    expect(form.text()).toContain('共享服务将重启')
    expect(form.text()).not.toMatch(/链接将失效|访客消息/)
    await field('文件路径').setValue('/other.txt')
    expect(form.text()).toContain('这项内容的临时链接将失效')
    await click('取消')
    await press(resourceSwitch('server.txt'))
    const text = dialog('暂停共享这项内容？').text()
    expect(text).toContain('共享服务将重启')
    expect(text).toContain('这项内容的临时链接将失效')
    expect(text).not.toMatch(/所有临时链接|访客消息/)
    await click('确认暂停')
    await press(resourceSwitch('server.txt'))
    const restore = dialog('恢复共享这项内容？')
    expect(restore.text()).toContain('共享服务将重启')
    expect(restore.text()).not.toContain('失效')
    await click('确认恢复')
    expect(resourceSwitch('server.txt').element.checked).toBe(true)
  })

  it('修改旧单文件的名称不会替用户开启下载', async () => {
    state.settings = server
    server.resources[0].allowDownload = false
    await openDesk()
    expect(row('server.txt').find('[role="switch"]').exists()).toBe(false)
    expect(button('移除', row('server.txt')).element.disabled).toBe(false)
    await click('编辑', row('server.txt'))
    await field('显示名称').setValue('改名.txt')
    await click('应用')
    expect(requests('save')).toHaveLength(0)
    expect(dialog('编辑共享内容').text()).toContain('此文件已禁止下载')
    await field('允许下载').setValue(true)
    await click('应用')
    expect(payload('save').resources[0].allowDownload).toBe(true)
  })

  it('在编辑时选定个人账号，撤下匿名链接入口；明确改回所有登录用户后才能再签发', async () => {
    state.running = true
    state.settings = server
    server.revision = 'account-rev'
    const accessKey = 'a'.repeat(32)
    const accounts = 'accounts?managementId=generation-1&page=1'
    const page = { page: 1, total: 1, users: [{ id: 7, username: 'lin', displayName: '林岚', status: 'active', accessKey }] }
    delayed[accounts] = Promise.resolve(Response.json(page))
    await openDesk()
    await click('编辑', row('server.txt'))
    expect(requests(accounts)).toHaveLength(0)
    await press(radio('指定账号'))
    await click('应用')
    expect(requests('save')).toHaveLength(0)
    const editor = dialog('编辑共享内容')
    expect(editor.text()).toContain('请至少选择一个')
    await editor.get('[aria-label="可选账号"] input[type="checkbox"]').setValue(true)
    expect(editor.text()).toContain('访问范围：指定账号（1）和管理员')
    expect(editor.text()).toContain('不能创建公开链接')
    expect(editor.text()).toContain('链接将失效')
    expect(editor.text()).not.toContain(accessKey)
    await click('应用')
    const saved = payload('save')
    expect(saved.revision).toBe('account-rev')
    expect(saved.resources[0].accountAccess).toEqual({ mode: 'selected', members: [accessKey] })
    expect(row('server.txt').text()).toContain('指定账号和管理员 · 只允许下载')
    expect(row('server.txt').find('.hd-link').exists()).toBe(false)
    expect(shareKind(state.settings.resources[0])).toBeNull()
    delayed[accounts] = Promise.resolve(Response.json(page))
    await click('编辑', row('server.txt'))
    expect(dialog('编辑共享内容').text()).toContain('管理员也在访问范围内。不能创建公开链接。')
    await press(radio('所有登录用户'))
    await click('应用')
    expect(payload('save', 1).resources[0].accountAccess).toEqual({ mode: 'all' })
    expect(button('生成下载链接', row('server.txt')).exists()).toBe(true)
  })

  it('访客主页添加文件不要求选人或加载账号', async () => {
    await openDesk()
    await click('添加共享内容')
    expect(dialog('添加共享内容').text()).not.toContain('指定账号')
    expect(calls.some(call => call.endpoint.startsWith('accounts?'))).toBe(false)
  })

  it.each(['open', 'password'] as const)('访客模式 %s 的收件目录不提示管理员可查看列表', async access => {
    state.settings.access = access
    await openDesk()
    await click('编辑', row('收件箱'))
    const form = dialog('编辑共享内容')
    expect(form.find('#hd-upload-only-hint').exists()).toBe(false)
    expect(form.text()).not.toContain('管理员仍可查看文件列表')
  })

  describe('账号共享的访问范围', () => {
    const accounts = 'accounts?managementId=generation-1&page=1'
    const accessKey = 'a'.repeat(32)
    const page = { page: 1, total: 1, users: [{ id: 7, username: 'lin', displayName: '林岚', status: 'active', accessKey }] }
    const selected = { mode: 'selected' as const, members: [accessKey] }

    beforeEach(() => {
      state.settings = server
      state.managementId = 'generation-1'
      server.revision = 'account-rev'
      delayed[accounts] = Promise.resolve(Response.json(page))
    })

    it('首次添加收件目录时注明管理员在范围内，不扩大所选账号或下载权限', async () => {
      await openDesk()
      await (await newDirectory()).setValue('/home/inbox')
      await press(radio('指定账号'))
      const form = dialog('添加共享内容')
      expect(form.get('[aria-label="共享权限"]').attributes('aria-describedby')).toBe('hd-upload-only-hint')
      expect(form.get('#hd-upload-only-hint').text()).toBe('管理员仍可查看文件列表，但不能预览或下载文件。')
      await field('允许浏览和下载').setValue(true)
      expect(form.find('#hd-upload-only-hint').exists()).toBe(false)
      await field('允许浏览和下载').setValue(false)
      await form.get('[aria-label="可选账号"] input[type="checkbox"]').setValue(true)
      expect(form.text()).toContain('管理员也在访问范围内。不能创建公开链接。')
      expect(form.text()).not.toContain('可下载')
      await click('应用', form)
      expect(payload('save').resources[1]).toMatchObject({ accountAccess: selected, allowUpload: true, allowDownload: false })
      expect(row('inbox').text()).toContain('指定账号和管理员 · 只允许上传')
    })

    it('拖入多个文件，在复制前指定账号，保存重试和整批撤销都不扩大受众', async () => {
      state.running = true
      const files = [new File(['a'], 'A & B.pdf'), new File(['b'], 'extra.txt')]
      await openDesk()
      await wrapper.get('main').trigger('drop', { dataTransfer: { files } })
      const form = dialog('导入文件')
      expect(form.text()).toContain('默认允许所有登录用户下载')
      expect(radio('所有登录用户').element.checked).toBe(true)
      expect(requests(accounts)).toHaveLength(0)
      await press(radio('指定账号'))
      expect(button('导入', form).element.disabled).toBe(true)
      expect(calls.some(call => call.endpoint.startsWith('import?'))).toBe(false)
      await form.get('[aria-label="可选账号"] input[type="checkbox"]').setValue(true)
      await poll()
      expect(form.get('[aria-label="已选账号"]').text()).toContain('林岚')
      expect(form.text()).toContain('所选账号和管理员可下载本次导入的所有副本。')
      expect(form.text().match(/管理员/g)).toHaveLength(1)
      expect(form.text()).toContain('不能创建公开链接')
      const finishCopy = holdRequest('import?name=A%20%26%20B.pdf')
      saveError = '保存失败'
      await click('导入', form)
      expect(radio('所有登录用户').element.closest('fieldset[disabled]')).not.toBeNull()
      expect(button('取消', form).element.disabled).toBe(true)
      finishCopy(Response.json({ path: '/data/copies/123.pdf' }))
      await flushPromises()
      const expected = [
        { ...readOnlyFile('/data/copies/123.pdf', files[0].name), accountAccess: selected },
        { ...readOnlyFile('/data/copies/456.txt', files[1].name), accountAccess: selected },
      ]
      expect(payload('save').resources.slice(1)).toEqual(expected)
      expect(form.get('[aria-label="已选账号"]').text()).toContain('林岚')
      expect(form.text()).not.toContain(accessKey)
      saveError = ''
      afterSave = () => { state.settings.revision = 'saved'; state.settings.resources.reverse() }
      await click('重试导入', form)
      expect(payload('save', 1)).toEqual(payload('save'))
      expect(calls.filter(call => call.endpoint.startsWith('import?'))).toHaveLength(2)
      expect(selectedName()).toBe(files[0].name)
      for (const file of files) {
        expect(row(file.name).text()).toContain('指定账号和管理员')
        expect(row(file.name).find('.hd-link').exists()).toBe(false)
      }
      await click('撤销添加')
      expect(payload('save', 2)).toMatchObject({ revision: 'saved', resources: server.resources })
    })

    it('点选文件也使用访问范围，明确使用默认范围时无需加载账号', async () => {
      await openDesk()
      const input = wrapper.get<HTMLInputElement>('[data-testid="host-import"]')
      Object.defineProperty(input.element, 'files', { value: [new File(['x'], 'extra.txt')] })
      await input.trigger('change')
      expect(radio('所有登录用户').element.checked).toBe(true)
      await click('导入', dialog('导入文件'))
      expect(payload('save').resources[1].accountAccess).toEqual({ mode: 'all' })
      expect(requests(accounts)).toHaveLength(0)
    })

    it.each(['更换服务', '切换访问方式', '更改设置'])('%s 后忽略迟到的选人列表，不把导入改为全员共享', async change => {
      state.running = true
      const finish = holdRequest(accounts)
      await openDesk()
      await wrapper.get('main').trigger('drop', { dataTransfer: { files: [new File(['x'], 'extra.txt')] } })
      await press(radio('指定账号'))
      if (change === '更换服务') state.managementId = 'generation-2'
      else if (change === '切换访问方式') state.settings = { ...server, mode: 'quick', access: 'open' }
      else server.revision = 'other'
      await poll()
      finish(Response.json(page))
      await flushPromises()
      const form = dialog('导入文件')
      expect(form.get('[role="alert"]').text()).toContain('重新打开')
      expect(form.find('.access-picker').exists()).toBe(false)
      expect(button('导入', form).element.disabled).toBe(true)
      expect(requests('import?name=extra.txt')).toHaveLength(0)
      expect(requests('save')).toHaveLength(0)
    })

    it('已暂停的旧文件只改访问范围，账号加载失败时保留原选择，不打开路径或重新授权下载', async () => {
      const original = { ...server.resources[0], disabled: true, allowDownload: false,
        accountAccess: { mode: 'selected' as const, members: ['b'.repeat(32), accessKey] } }
      server.resources[0] = original
      delayed[accounts] = Promise.resolve(Response.json({ error: '加载失败' }, { status: 500 }))
      await openDesk()
      await click('更改访问范围', row(original.name))
      const form = dialog('更改访问范围')
      expect(form.text()).toContain('保存不会恢复共享')
      expect(form.text()).toContain('恢复后仍沿用原来的上传和下载权限')
      expect(form.text()).toContain('管理员也在访问范围内。不能创建公开链接。')
      expect(form.text()).not.toContain('可下载')
      expect(form.text()).toContain('账号加载失败，已保留原选择')
      expect(form.find('textarea, [aria-label="共享类型"]').exists()).toBe(false)
      expect(form.get('[aria-label="已选账号"]').findAll('button')).toHaveLength(2)
      expect(button('应用', form).element.disabled).toBe(true)
      delayed[accounts] = Promise.resolve(Response.json(page))
      await click('重试', form)
      await click('移除 不可用账号 1', form)
      expect(form.text()).toContain('访问范围：指定账号（1）和管理员；移除 1 个账号')
      expect(form.get('[aria-label="已选账号"]').text()).toContain('林岚')
      await click('应用', form)
      expect(payload('save').resources).toEqual([{ ...original, accountAccess: selected }])
      expect(row(original.name).text()).toContain('已暂停 · 指定账号和管理员 · 不允许访问')
      expect(requests('pick')).toHaveLength(0)
      expect(requests('reveal')).toHaveLength(0)
      expect(requests('start')).toHaveLength(0)
    })

    it('暂停的文件夹可明确改回所有登录用户，保存后仍需单独恢复', async () => {
      const original: Resource = { ...server.resources[0], type: 'directory', name: '档案', path: '/home/档案',
        disabled: true, allowUpload: true, allowDownload: false, accountAccess: selected }
      server.resources[0] = original
      await openDesk()
      await click('更改访问范围', row('档案'))
      await click('移除 林岚 (@lin)')
      expect(button('应用').element.disabled).toBe(true)
      await press(radio('所有登录用户'))
      await click('应用')
      const updated = { ...original, accountAccess: { mode: 'all' } }
      expect(payload('save').resources).toEqual([updated])
      expect(resourceSwitch('档案').element.checked).toBe(false)
      await press(resourceSwitch('档案'))
      expect(payload('save', 1).resources).toEqual([{ ...updated, disabled: false }])
    })
  })

  it('共享未启动时不提示重启；账号模式移除仍会撤销该项已有的链接', async () => {
    state.settings = server
    await openDesk()
    await click('移除', row('server.txt'))
    const text = dialog('移除共享内容？').text()
    expect(text).not.toMatch(/重启|重新连接|所有临时链接/)
    expect(text).toContain('这项内容的临时链接将失效')
  })

  it('设置保存只提示正在运行的访客服务实际会丢失的内容', async () => {
    state.running = true
    state.settings.visitorChat = false
    await openDesk()
    await click('设置')
    const form = dialog('设置')
    expect(form.text()).not.toContain('重启')
    await field('端口').setValue('18888')
    expect(form.text()).toContain('所有临时链接将失效')
    expect(form.text()).not.toContain('访客消息')
    await field('端口').setValue('17878')
    expect(form.text()).not.toContain('重启')
    await click('取消')
    state.settings.visitorChat = true
    await poll()
    await click('设置')
    await click('访问方式')
    await press(toggle('允许访客发送消息'))
    expect(dialog('设置').text()).toContain('访客消息会清空，所有临时链接将失效')
  })

  it('保存后多个新增项与草稿相同，无法唯一匹配时不认领任何 ID', async () => {
    await openDesk()
    afterSave = () => {
      const duplicate = state.settings.resources.find(r => r.id === 'new2')!
      state.settings.resources.push({ ...duplicate, id: 'another' })
    }
    await addDirectory('/home/duplicate')
    await click('开启共享')
    expect(requests('link')).toHaveLength(0)
    expect(selectedName()).toBeNull()
  })

  it('服务端未返回新增目标时，不能认领原来同路径、同名的资源', async () => {
    state.settings.resources[0].name = 'inbox'
    await openDesk()
    afterSave = () => { state.settings.resources = state.settings.resources.filter(r => r.id !== 'new2') }
    await addDirectory('/home/inbox')
    await click('开启共享')
    expect(requests('link')).toHaveLength(0)
    expect(selectedName()).toBeNull()
  })

  it('启动时替换同 ID 的内容，不保留过期选择或改选其他文件', async () => {
    await openDesk()
    expect(selectedName()).toBe('收件箱')
    afterStart = () => { state.settings.resources[0].path = '/home/private' }
    await click('开启共享')
    await poll()
    expect(selectedName()).toBeNull()
    expect(requests('link')).toHaveLength(0)
    expectNoTemporaryLink()
  })

  it.each([
    ['删除目标', (rows: Resource[]) => rows.shift()],
    ['相同内容换了 ID', (rows: Resource[]) => { rows[0].id = 'replacement' }],
    ['同 ID 更换路径', (rows: Resource[]) => { rows[0].path = '/home/private' }],
    ['同 ID 更换名称', (rows: Resource[]) => { rows[0].name = '新收件箱' }],
    ['同 ID 更换权限', (rows: Resource[]) => { rows[0].allowDownload = true }],
    ['同 ID 改为文件', (rows: Resource[]) => { rows[0] = { ...rows[1], id: 'inbox' } }],
    ['同 ID 暂停共享', (rows: Resource[]) => { rows[0].disabled = true }],
    ['重复使用 ID', (rows: Resource[]) => { rows[1].id = rows[0].id }],
  ] as const)('签发前其他窗口%s，清除选择并拒绝签发', async (_, mutate) => {
    state.running = true
    await openDesk()
    await openLink('收件箱', '收件')
    mutate(state.settings.resources)
    await click('生成链接')
    expect(requests('link')).toHaveLength(0)
    expectNoTemporaryLink()
    expect(selectedName()).toBeNull()
  })

  it('手动生成前后重新核对目标，期间同 ID 内容变化不显示返回的二维码', async () => {
    state.running = true
    await openDesk()
    const expected = { ...state.settings.resources[1] }
    afterLink = () => { state.settings.resources[1].path = '/home/private.pdf' }
    await issue('notes.txt', '下载')
    expectLink(expected)
    expectNoTemporaryLink()
    expect(toDataURL).not.toHaveBeenCalledWith(`${origin}/share/share-token`, expect.anything())
  })

  it('轮询发现同 ID 内容变化时丢弃旧链接，即使内容恢复也不再显示', async () => {
    await openDesk()
    await click('开启共享')
    await issue('收件箱', '收件')
    expect(wrapper.find(linkQR).exists()).toBe(true)
    state.settings.resources[0].path = '/home/replaced'
    await poll()
    expectNoTemporaryLink()
    state.settings.resources[0].path = '/home/inbox'
    await poll()
    expectNoTemporaryLink()
    expect(requests('link')).toHaveLength(1)
  })

  it('绑定所有网卡时优先选择局域网地址；切换至回环地址同步撤下二维码', async () => {
    state.settings.host = '0.0.0.0'
    state.settings.autoHost = false
    state.addresses.unshift(loopback)
    await openDesk()
    await click('开启共享')
    expect(requests('link')).toHaveLength(0)
    const select = named<HTMLSelectElement>('select', '本机地址')
    expect(select.element.value).toBe(origin)
    expect(wrapper.get(address).text()).toBe(origin)
    expect(wrapper.find(mainQR).exists()).toBe(true)
    await select.setValue(loopback)
    expect(wrapper.get(address).text()).toBe(loopback)
    expect(wrapper.find(mainQR).exists()).toBe(false)
    await select.setValue(origin)
    await flushPromises()
    expect(wrapper.find(mainQR).exists()).toBe(true)
    await issue('收件箱', '收件')
    expect(field('临时链接').element.value).toBe(`${origin}/share/share-token`)
  })

  it('仅本机共享在启动和生成链接后切换状态，不显示回环二维码', async () => {
    state.settings.host = '127.0.0.1'
    state.settings.autoHost = false
    state.addresses = [loopback]
    await openDesk()
    await click('开启共享')
    expect(wrapper.get(address).text()).toBe(loopback)
    expect(wrapper.get('.hd-access').text()).toContain('请选择局域网地址')
    expect(requests('link')).toHaveLength(0)
    await issue('收件箱', '收件')
    expect(dialog('临时收件链接').text()).toContain('只能在本机打开')
    expect(field('临时链接').element.value).toBe(`${loopback}/share/share-token`)
    expect(button('复制链接', dialog('临时收件链接')).element.disabled).toBe(false)
    expect(wrapper.find(linkQR).exists()).toBe(false)
    await click('关闭')
    await issue('notes.txt', '下载')
    expect(field('临时链接').element.value).toBe(`${loopback}/share/share-token`)
    expect(toDataURL).not.toHaveBeenCalled()
    expect(wrapper.find(linkQR).exists()).toBe(false)
    await click('关闭')
    await click('停止共享')
    expect(wrapper.find(address).exists()).toBe(false)
    expectNoTemporaryLink()
  })

  describe('路径原样校验', () => {
    async function expectBlocked() {
      const editor = wrapper.getComponent(ResourceEditor)
      await wrapper.get('dialog form').trigger('submit')
      expect(editor.emitted('apply')).toBeUndefined()
      expect(wrapper.get('dialog [role="alert"]').text()).not.toBe('')
      expect(wrapper.get('dialog textarea').attributes('aria-invalid')).toBe('true')
      expect(requests('save')).toHaveLength(0)
      expect(requests('start')).toHaveLength(0)
      expect(requests('link')).toHaveLength(0)
    }

    it('原生选择异常、空结果和非法文件名不能沿用之前的文件，重新选择后只分享新文件', async () => {
      await openDesk()
      await click('编辑', row('notes.txt'))
      const path = field('文件路径')
      for (const response of [
        Response.json({ error: '文件路径不受支持。' }, { status: 400 }),
        Response.json({ path: '' }),
        Response.json({ path: '/home/notes.txt ' }),
        Response.json({ path: '/home/no\r\ntes.txt' }),
        Response.json({ path: '/home/no\0tes.txt' }),
        Response.json({ path: '/home/\ud800.txt' }),
      ]) {
        await path.setValue('/home/notes.txt')
        delayed.pick = Promise.resolve(response)
        await click('浏览')
        expect(path.element.value).toBe('')
        await field('显示名称').setValue('文件')
        await expectBlocked()
      }
      const valid = '/home/简报 🗂️ 01.txt'
      delayed.pick = Promise.resolve(Response.json({ path: valid }))
      await click('浏览')
      expect(path.element.value).toBe(valid)
      await click('应用')
      await click('开启共享')
      await issue('文件', '下载')
      expect(payload('save').resources[1].path).toBe(valid)
      expect(payload('link')).toMatchObject({ id: 'notes', kind: 'download', expected: { path: valid } })
    })

    it('手输目录拒绝首尾空白、控制符和无效字符，纠正后原样保留内部空格、Unicode 和尾斜杠', async () => {
      await openDesk()
      const path = await newDirectory()
      for (const invalid of [
        '/home/inbox ', ' /home/inbox', '/home/inbox\u3000', '/home/in\rbox', '/home/in\nbox',
        '/home/in\0box', '/home/in\tbox', '/home/in\ufffdbox', '/home/in\ud800box', '/home/in\udcffbox',
      ]) {
        await path.setValue(invalid)
        await expectBlocked()
      }
      const valid = '/home/收件 📥 订单/'
      await path.setValue(valid)
      await click('应用')
      expect(selectedName()).toBe('收件 📥 订单')
      await click('开启共享')
      await issue('收件 📥 订单', '收件')
      expect(payload('save').resources[2].path).toBe(valid)
      expect(payload('link')).toMatchObject({ kind: 'upload', expected: { path: valid } })
    })

    it('粘贴多行路径时阻止浏览器拼接或回退到旧目录，随后可原样选择 Windows 目录', async () => {
      await openDesk()
      const path = await newDirectory()
      for (const separator of ['\r', '\n', '\r\n']) {
        await path.setValue('/home/inbox')
        path.element.select()
        const paste = new Event('paste', { bubbles: true, cancelable: true })
        Object.defineProperty(paste, 'clipboardData', { value: { getData: () => `/home/in${separator}box` } })
        path.element.dispatchEvent(paste)
        expect(paste.defaultPrevented).toBe(true)
        await expectBlocked()
        expect(path.element.value).toBe('')
      }
      const valid = 'C:\\项目 文件\\收件箱\\'
      delayed.pick = Promise.resolve(Response.json({ path: valid }))
      await click('浏览')
      expect(path.element.value).toBe(valid)
      await click('应用')
      expect(payload('save').resources[2]).toMatchObject({ path: valid, name: '收件箱' })
      expect(requests('link')).toHaveLength(0)
    })
  })

  it('原生选文件后轮询不覆盖输入，保存失败可重试；切换访问方式后取消仍保留原资源', async () => {
    await openDesk()
    await click('添加共享内容')
    await press(radio('文件'))
    await click('浏览')
    expect(payload('pick')).toEqual({ type: 'file' })
    await poll()
    expect(field('文件路径').element.value).toBe('/home/slides.pdf')
    saveError = '无法打开共享路径'
    await click('应用')
    expect(dialog('添加共享内容').get('[role="alert"]').text()).toContain(saveError)
    expect(payload('save').resources[2]).toEqual(readOnlyFile('/home/slides.pdf'))
    expect(field('文件路径').element.value).toBe('/home/slides.pdf')
    expect(state.settings.resources).toHaveLength(2)
    saveError = ''
    await click('应用')
    expect(selectedName()).toBe('slides.pdf')
    await click('设置')
    await click('访问方式')
    await press(radio('账号登录'))
    await click('取消')
    expect(row('slides.pdf').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('server.txt')
    expect(requests('save')).toHaveLength(2)
    expect(requests('start')).toHaveLength(0)
  })

  it('首次切换账号登录默认关闭浏览器管理员登录，无需配置管理员密码即可保存', async () => {
    await openDesk()
    await click('设置')
    await click('访问方式')
    await press(radio('账号登录'))
    expectAdminFieldsHidden()
    await click('保存设置')
    expect(requests('save')).toHaveLength(1)
    expect(payload('save')).toEqual(server)
    expect(state.adminConfigured).toBe(false)
    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(requests('start')).toHaveLength(0)
  })

  it('开启浏览器管理员登录并填写密码后再次关闭，保存时不提交隐藏密码', async () => {
    state.settings = server
    await openDesk()
    await click('设置')
    await click('访问方式')
    expectAdminFieldsHidden()
    await press(toggle('允许浏览器登录管理员账号'))
    await field('管理员密码').setValue('discard-me')
    await press(toggle('允许浏览器登录管理员账号'))
    expectAdminFieldsHidden()
    await click('保存设置')
    expect(payload('save')).toEqual(server)
    expect(state.adminConfigured).toBe(false)
    expect(requests('save')).toHaveLength(1)
  })

  it('允许按 ID 停用与管理员重名的旧普通账号，托管访客仍在访问方式中管理', async () => {
    state.settings = server
    state.managementId = 'stopped'
    const endpoint = 'accounts?managementId=stopped&page=1'
    const respond = holdRequest(endpoint)
    await openDesk()
    await click('账号')
    respond(Response.json({ page: 1, total: 2, hostGuestId: 7, users: [
      { id: 6, username: server.username, status: 'active' },
      { id: 7, username: 'guest', status: 'active' },
    ] }))
    await flushPromises()
    delete delayed[endpoint]
    const list = dialog('账号').findAll('li')
    expect(list[1].text()).toContain('在访问方式中管理')
    expect(list[1].findAll('button')).toHaveLength(0)
    await click('停用', list[0])
    const confirm = dialog('停用账号')
    expect(confirm.text()).toContain('已开始的传输可继续')
    await confirm.get('form').trigger('submit')
    await flushPromises()
    expect(payload('account?managementId=stopped')).toEqual({ action: 'disable', id: 6 })
  })

  it('首次允许浏览器登录管理员账号必须设置密码，不夹带访问密码或其他资源', async () => {
    await openDesk()
    await click('设置')
    await click('访问方式')
    await press(radio('访问密码'))
    await field('访问密码').setValue('discard-me')
    await press(radio('账号登录'))
    expect(requests('profile?mode=server')).toHaveLength(1)
    expectAdminFieldsHidden()
    await press(toggle('允许浏览器登录管理员账号'))
    await field('管理员账号').setValue('desk-admin')
    expect(field('管理员密码').element.value).toBe('')
    await click('保存设置')
    expect(requests('save')).toHaveLength(0)
    await field('管理员密码').setValue('1234')
    await press(toggle('允许访客访问'))
    await field('访客密码').setValue('4321')
    await click('保存设置')
    expect(payload('save')).toEqual({ ...server, remoteAdmin: true, username: 'desk-admin', password: '1234', guestPassword: '4321' })
    expect(requests('start')).toHaveLength(0)
    await click('开启共享')
    expect(wrapper.get(address).text()).toBe(origin)
    expect(requests('link')).toHaveLength(0)
    expect(toDataURL).toHaveBeenCalledWith(origin, expect.anything())
  })

  it('已有密码留空不重置，关闭 guest 不发密码，系统集成由用户逐项开启', async () => {
    state.settings = server
    state.adminConfigured = true
    state.guestEnabled = true
    await openDesk()
    await click('设置')
    await click('访问方式')
    await field('访客密码').setValue('discard-me')
    await press(toggle('允许访客访问'))
    await click('系统')
    expect(requests('context-menu')).toHaveLength(0)
    expect(requests('autostart')).toHaveLength(0)
    await press(toggle('登录系统时打开文件传输台'))
    await press(toggle('在文件右键菜单中显示「用文件传输台分享」'))
    expect(payload('context-menu')).toEqual({ enabled: true })
    expect(payload('autostart')).toEqual({ enabled: true })
    await click('保存设置')
    expect(payload('save')).toEqual({ ...server, disableGuest: true })
  })

  it('手输目录支持编辑、独立权限和移除，未开启下载的目录不放开浏览', async () => {
    state.settings = server
    state.adminConfigured = true
    await openDesk()
    await addDirectory('/home/other')
    await click('编辑', row('other'))
    await field('显示名称').setValue('另一个目录')
    await click('应用')
    await click('移除', row('server.txt'))
    await click('确认移除', dialog('移除共享内容？'))
    expect(payload('save', 2).resources).toEqual([
      { type: 'directory', name: '另一个目录', path: '/home/other', id: 'new1', allowDownload: false, allowUpload: true },
    ])
  })

  it('确认后才复制多个文件，保存失败不列出副本；重试不重复复制，重排后仍选择第一份', async () => {
    await openDesk()
    const file = new File(['test'], 'A & B.pdf')
    const extra = new File(['extra'], 'extra.txt')
    const input = wrapper.get<HTMLInputElement>('[data-testid="host-import"]')
    expect(input.element.multiple).toBe(true)
    Object.defineProperty(input.element, 'files', { value: [file, extra] })
    await input.trigger('change')
    expect(dialog('导入文件').text()).toContain(file.name)
    expect(dialog('导入文件').text()).toContain(extra.name)
    expect(dialog('导入文件').find('.access-picker').exists()).toBe(false)
    const endpoint = 'import?name=A%20%26%20B.pdf'
    expect(requests(endpoint)).toHaveLength(0)
    expect(requests('import?name=extra.txt')).toHaveLength(0)
    saveError = '保存失败'
    await click('导入')
    expect(requests(endpoint)[0].request.body).toBe(file)
    expect(new Headers(requests(endpoint)[0].request.headers).get('Content-Type')).toBe('application/octet-stream')
    expect(wrapper.findAll(rows).some(item => item.text().includes(file.name))).toBe(false)
    saveError = ''
    afterSave = () => state.settings.resources.reverse()
    await click('重试导入', dialog('导入文件'))
    expect(requests(endpoint)).toHaveLength(1)
    expect(requests('import?name=extra.txt')).toHaveLength(1)
    expect(payload('save', 1).resources.slice(2)).toEqual([
      readOnlyFile('/data/copies/123.pdf', file.name), readOnlyFile('/data/copies/456.txt', extra.name),
    ])
    expect(selectedName()).toBe(file.name)
    await click('开启共享')
    await issue(file.name, '下载')
    expectLink({ ...readOnlyFile('/data/copies/123.pdf', file.name), id: 'new2' })
  })

  it('撤销一次多文件导入只移除这批共享，保留旧项目和本机副本', async () => {
    state.settings.revision = 'initial'
    const original = [...state.settings.resources]
    afterSave = () => { state.settings.revision = `saved-${requests('save').length}`; state.settings.resources.reverse() }
    await openDesk()
    const files = [new File(['a'], 'A & B.pdf'), new File(['b'], 'extra.txt')]
    await wrapper.get('main').trigger('drop', { dataTransfer: { files } })
    await click('导入')
    expect(state.settings.resources).toHaveLength(4)
    expect(wrapper.get('.hd-banner p').text()).toBe('已添加 2 个文件副本。要让其他设备下载，请先开启共享。')
    expect(wrapper.get('#hd-undo-impact').text()).toContain('不删除本机文件')
    await click('撤销添加')
    expect(payload('save', 1)).toMatchObject({ revision: 'saved-1', resources: original.slice().reverse() })
    expect(state.settings.resources).toHaveLength(2)
    expect(wrapper.text()).toContain('已撤销添加')
    expect(wrapper.find('#hd-undo-impact').exists()).toBe(false)
    expect(calls.filter(call => call.endpoint.startsWith('import?'))).toHaveLength(2)
  })

  it('导入后的下载指引跟随共享状态，仅本机或地址失效时不引导手机下载', async () => {
    state.settings.revision = 'first'
    afterSave = () => { state.settings.revision = 'added' }
    await openDesk()
    await wrapper.get('main').trigger('drop', { dataTransfer: { files: [new File(['x'], 'extra.txt')] } })
    await click('导入')
    const banner = () => wrapper.get('.hd-banner p').text()
    expect(banner()).toContain('请先开启共享')
    await click('开启共享')
    expect(banner()).toBe('已添加 1 个文件副本。在手机的共享首页点文件旁的「下载」。')
    for (const addresses of [[loopback], []]) {
      state.addresses = addresses
      await poll()
      expect(banner()).toBe('已添加 1 个文件副本。')
    }
    expect(button('撤销添加').exists()).toBe(true)
  })

  it('添加后提示撤销带来的重启，其他窗口更改设置后不能撤销旧操作', async () => {
    state.settings.revision = 'initial'
    state.running = true
    state.settings.visitorChat = true
    await openDesk()
    await click('添加共享内容')
    expect(field('文件路径').attributes('aria-describedby')).toBe('hd-file-hint')
    expect(dialog('添加共享内容').get('#hd-file-hint').text()).toContain('不另存副本')
    await field('文件路径').setValue('/home/photos.png')
    await click('应用')
    expect(wrapper.get('#hd-undo-impact').text()).toContain('访客消息会清空')
    const undo = button('撤销添加')
    state.settings.revision = 'changed'
    await poll()
    expect(wrapper.find('#hd-undo-impact').exists()).toBe(false)
    await undo.trigger('click')
    expect(requests('save')).toHaveLength(1)
  })

  it('拖入文件后取消，不上传或保存副本', async () => {
    await openDesk()
    const file = new File(['test'], 'A & B.pdf')
    await wrapper.get('main').trigger('drop', { dataTransfer: { files: [file] } })
    expect(dialog('导入文件').text()).toContain(file.name)
    expect(dialog('导入文件').text()).toContain('共享的是副本')
    await click('取消', dialog('导入文件'))
    expect(requests('import?name=A%20%26%20B.pdf')).toHaveLength(0)
    expect(requests('save')).toHaveLength(0)
  })

  it('拖入文件夹后由用户确认原路径和权限，不猜测目录或复制内容', async () => {
    await openDesk()
    const directory = { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true, fullPath: '/other/unsafe' }) }
    const dropFolder = () => wrapper.get('main').trigger('drop', { dataTransfer: { files: [], items: [directory] } })
    await dropFolder()
    expect(dialog('添加共享内容').text()).toContain('选择原文件夹')
    expect(wrapper.find('#hd-file-hint').exists()).toBe(false)
    expect(radio('文件夹').element.checked).toBe(true)
    expect(field('文件夹路径').element.value).toBe('')
    expect(field('显示名称').element.value).toBe('')
    expect(requests('pick')).toHaveLength(0)
    await click('取消')
    await click('添加共享内容')
    expect(radio('文件').element.checked).toBe(true)
    await click('取消')
    await dropFolder()
    delayed.pick = Promise.resolve(Response.json({ path: '/home/照片' }))
    await click('浏览')
    expect(payload('pick')).toEqual({ type: 'directory' })
    expect(field('文件夹路径').element.value).toBe('/home/照片')
    expect(requests('save')).toHaveLength(0)
    await field('允许上传').setValue(true)
    await click('应用')
    expect(payload('save').resources[2]).toMatchObject({ path: '/home/照片', type: 'directory', allowUpload: true })
    expect(calls.some(call => call.endpoint.startsWith('import?'))).toBe(false)
  })

  describe('本机窗口拖入文件夹', () => {
    const id = '105ccc549522450b8c954e954050e932'
    const name = '行程 资料'
    const path = `C:\\共享\\${name}`
    const directory = { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true, fullPath: '/virtual' }) }
    const drop = () => wrapper.get('main').trigger('drop', { dataTransfer: { files: [], items: [directory] } })

    afterEach(() => vi.restoreAllMocks())

    it('只把可信事件提供的 File 交给当前主控，不传虚拟路径，旧运行时退回手选', () => {
      history.replaceState({}, '', '/control')
      const post = vi.fn()
      vi.stubGlobal('chrome', { webview: { postMessageWithAdditionalObjects: post } })
      vi.stubGlobal('crypto', { randomUUID: () => '105ccc54-9522-450b-8c95-4e954050e932' })
      const file = new File([], name)
      const item = { getAsFile: () => file }
      expect(folderBridge.handOffFolder(false, item)).toBeUndefined()
      expect(folderBridge.handOffFolder(true, { getAsFile: () => null })).toBeUndefined()
      expect(post).not.toHaveBeenCalled()
      expect(folderBridge.handOffFolder(true, item)).toEqual({ id, name })
      expect(post).toHaveBeenCalledWith(`ftd:folder-drop:${id}`, [file])
      post.mockImplementationOnce(() => { throw new Error('unsupported') })
      expect(folderBridge.handOffFolder(true, item)).toBeUndefined()
      history.replaceState({}, '', '/control-other')
      expect(folderBridge.handOffFolder(true, item)).toBeUndefined()
      expect(post).toHaveBeenCalledTimes(2)
    })

    it('自动填入原目录，确认权限后才保存，拒绝后重试仍核对原目录身份', async () => {
      const finishSystem = holdRequest('system')
      await openDesk()
      expect(requests('system')).toHaveLength(1)
      vi.spyOn(folderBridge, 'handOffFolder').mockReturnValueOnce({ id, name })
      delayed.pick = Promise.resolve(Response.json({ path }))
      await drop()
      await flushPromises()
      expect(payload('pick')).toEqual({ type: 'directory', dropId: id })
      expect(field('文件夹路径').element.value).toBe(path)
      expect(dialog('添加共享内容').text()).toContain('直接共享原文件夹')
      expect(requests('save')).toHaveLength(0)
      finishSystem(Response.json(system))
      await flushPromises()
      expect(field('文件夹路径').element.value).toBe(path)
      await field('允许上传').setValue(true)
      saveError = '请重新选择文件夹。'
      await click('应用')
      expect(payload('save').dropId).toBe(id)
      expect(dialog('添加共享内容').text()).toContain(saveError)
      saveError = ''
      await click('应用')
      expect(payload('save', 1)).toEqual(payload('save'))
      expect(payload('save').resources[2]).toEqual({ id: '', type: 'directory', name, path, allowDownload: true, allowUpload: true })
      expect(calls.some(call => call.endpoint.startsWith('import?'))).toBe(false)
      expect(state.settings).not.toHaveProperty('dropId')
    })

    it.each(['浏览', '手动输入', '切换类型', '关闭', '超时'])('%s 后不让迟到的原目录覆盖当前选择', async action => {
      await openDesk()
      vi.spyOn(folderBridge, 'handOffFolder').mockReturnValueOnce({ id, name })
      const reply = holdRequest('pick')
      await drop()
      expect(dialog('添加共享内容').text()).toContain('正在读取文件夹路径')
      const chosen = 'D:\\另一个文件夹'
      if (action === '浏览') {
        delayed.pick = Promise.resolve(Response.json({ path: chosen }))
        await click('浏览')
      } else if (action === '手动输入') {
        await field('文件夹路径').setValue(chosen)
        await field('文件夹路径').setValue('')
      } else if (action === '切换类型') {
        await press(radio('文件'))
        await press(radio('文件夹'))
      } else if (action === '关闭') {
        await click('取消')
        await drop()
      } else {
        await vi.advanceTimersByTimeAsync(2501)
      }
      expect(requests('pick')[0].request.signal?.aborted).toBe(true)
      reply(Response.json({ path }))
      await flushPromises()
      expect(field('文件夹路径').element.value).toBe(action === '浏览' ? chosen : '')
      if (action !== '浏览') await field('文件夹路径').setValue(chosen)
      await click('应用')
      expect(payload('save').resources[2].path).toBe(chosen)
      expect(payload('save')).not.toHaveProperty('dropId')
    })

    it('目录名称不符、路径无效或交接不可用时仍可手选，不自动保存', async () => {
      await openDesk()
      vi.spyOn(folderBridge, 'handOffFolder').mockReturnValue({ id, name })
      for (const next of ['C:\\另一个文件夹', '/virtual', '', `C:\\公\n用\\${name}`]) {
        delayed.pick = Promise.resolve(Response.json({ path: next }))
        await drop()
        await flushPromises()
        expect(field('文件夹路径').element.value).toBe('')
        expect(dialog('添加共享内容').text()).toContain('选择原文件夹')
        expect(button('应用').element.disabled).toBe(true)
        await click('取消')
      }
      expect(requests('save')).toHaveLength(0)
    })
  })

  it('混合拖入文件与文件夹或拖入多个目录时，不导入部分文件', async () => {
    await openDesk()
    const folder = { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true }) }
    const file = { kind: 'file', webkitGetAsEntry: () => ({ isFile: true }) }
    for (const items of [[folder, file], [folder, folder]]) {
      await wrapper.get('main').trigger('drop', { dataTransfer: { items, files: [new File(['a'], 'a.txt')] } })
      expect(wrapper.get('[role="alert"]').text()).toContain('单独拖入一个文件夹')
      expect(wrapper.find('dialog').exists()).toBe(false)
    }
    expect(requests('save')).toHaveLength(0)
    expect(calls.some(call => call.endpoint.startsWith('import?'))).toBe(false)
  })

  describe('定位共享文件', () => {
    const search = () => wrapper.get<HTMLInputElement>('input[type="search"]')
    const banner = () => wrapper.get('[aria-label="待分享文件"]')
    function trackRows() {
      const scrolled: HTMLElement[] = []
      vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function (this: HTMLElement) {
        if (this.matches(rows)) scrolled.push(this)
      })
      return scrolled
    }

    it('右键查看已选中的暂停项会移除遮挡筛选，只在点恢复开关后才修改共享', async () => {
      state.settings.resources.reverse()
      state.settings.resources[0].disabled = true
      system.pendingFile = '/home/notes.txt'
      await openDesk()
      expect(selectedName()).toBe('notes.txt')
      expect(banner().text()).toContain('已在共享列表，仍处于暂停状态。')
      expect(banner().text()).not.toMatch(/添加到共享文件|供下载|重启/)
      await search().setValue('收件箱')
      const scrolled = trackRows()
      await click('在列表中查看')
      expect(search().element.value).toBe('')
      expect(scrolled).toHaveLength(1)
      expect(scrolled[0]).toBe(row('notes.txt').element)
      expect(document.activeElement).toBe(button('notes.txt').element)
      expect(resourceSwitch('notes.txt').element.checked).toBe(false)
      expect(row('notes.txt').find('[aria-label="更改访问范围"]').exists()).toBe(false)
      expect(requests('save')).toHaveLength(0)
      expect(wrapper.find('[aria-label="待分享文件"]').exists()).toBe(false)
      await press(resourceSwitch('notes.txt'))
      expect(requests('save')).toHaveLength(1)
      expect(resourceSwitch('notes.txt').element.checked).toBe(true)
    })

    it('账号域已有文件仅定位，保留命中路径的筛选，不提示重启或创建共享', async () => {
      state.running = true
      state.settings = server
      server.resources.unshift({ ...readOnlyFile('/home/first'), id: 'first' })
      system.pendingFile = '/home/server.txt'
      await openDesk()
      expect(banner().text()).toContain('已在共享列表')
      expect(banner().text()).not.toMatch(/暂停|供下载|重启/)
      await search().setValue(' /HOME/seR ')
      const scrolled = trackRows()
      await click('在列表中查看')
      expect(search().element.value).toBe(' /HOME/seR ')
      expect(wrapper.find('dialog').exists()).toBe(false)
      expect(selectedName()).toBe('server.txt')
      expect(scrolled[0]).toBe(row('server.txt').element)
      expect(requests('save')).toHaveLength(0)
      expect(requests('link')).toHaveLength(0)
    })

    it('按住查看时共享项被移除，不复用旧按钮或把旧点击当成新增', async () => {
      system.pendingFile = '/home/notes.txt'
      await openDesk()
      await search().setValue('notes')
      const view = button('在列表中查看')
      await view.trigger('pointerdown')
      state.settings.resources.pop()
      await poll()
      const add = button('添加到共享文件')
      expect(add.element).not.toBe(view.element)
      expect(view.element.isConnected).toBe(false)
      await view.trigger('click')
      await flushPromises()
      expect(requests('save')).toHaveLength(0)
      expect(search().element.value).toBe('notes')
      state.settings = server
      await poll()
      expect(search().element.value).toBe('')
      expect(button('添加到共享文件').element).not.toBe(add.element)
    })

    it('右键原件在首次保存前指定账号，失败保留选择，成功后才清除待处理并定位', async () => {
      state.running = true
      state.settings = server
      server.revision = 'original-v1'
      system.pendingFile = '/home/new.txt'
      const accessKey = 'a'.repeat(32)
      delayed['accounts?managementId=generation-1&page=1'] = Promise.resolve(Response.json({
        page: 1, total: 1, users: [{ id: 7, username: 'lin', displayName: '林岚', status: 'active', accessKey }],
      }))
      await openDesk()
      const add = button('添加到共享文件')
      const description = banner().get(`#${add.attributes('aria-describedby')}`).text()
      expect(description).toContain('直接共享所选文件供下载，不另存副本。')
      expect(description).toContain('共享服务将重启')
      await search().setValue('server')
      const scrolled = trackRows()
      await press(add)
      const form = dialog('共享原文件')
      expect(form.get('strong').text()).toBe('new.txt')
      expect(form.get('.hd-path').text()).toBe('/home/new.txt')
      expect(form.text()).toContain('直接共享原文件，不另存副本。')
      expect(form.text()).toContain('共享服务将重启')
      expect(radio('所有登录用户').element.checked).toBe(true)
      await press(radio('指定账号'))
      expect(button('确认添加', form).element.disabled).toBe(true)
      expect(requests('save')).toHaveLength(0)
      await form.get('[aria-label="可选账号"] input[type="checkbox"]').setValue(true)
      expect(form.text()).toContain('所选账号和管理员可下载。')
      expect(form.text().match(/管理员/g)).toHaveLength(1)
      expect(form.text()).toContain('不能创建公开链接')
      saveError = '保存失败'
      await click('确认添加', form)
      const file = { ...readOnlyFile('/home/new.txt'), accountAccess: { mode: 'selected', members: [accessKey] } }
      expect(payload('save').resources).toEqual([...server.resources, file])
      expect(form.get('[role="alert"]').text()).toBe(saveError)
      expect(form.get('[aria-label="已选账号"]').text()).toContain('林岚')
      expect(search().element.value).toBe('server')
      expect(scrolled).toHaveLength(0)
      expect(banner().text()).toContain('/home/new.txt')
      saveError = ''
      await click('确认添加', form)
      expect(payload('save', 1)).toEqual(payload('save'))
      expect(wrapper.find('[aria-label="待分享文件"]').exists()).toBe(false)
      expect(calls.some(call => call.endpoint.startsWith('import?'))).toBe(false)
      expect(search().element.value).toBe('')
      expect(scrolled[0]).toBe(row('new.txt').element)
      expect(selectedName()).toBe('new.txt')
      expect(row('new.txt').find('.hd-link').exists()).toBe(false)
    })

    it('右键原件取消后仍可处理，跨代旧按钮不能代为确认，未开启共享时可明确选全员', async () => {
      state.settings = server
      state.managementId = 'local-1'
      system.pendingFile = 'C:\\Work\\报告 2.pdf'
      await openDesk()
      const old = button('添加到共享文件')
      await press(old)
      await click('取消', dialog('共享原文件'))
      expect(banner().text()).toContain('报告 2.pdf')
      state.managementId = 'local-2'
      await poll()
      expect(old.element.isConnected).toBe(false)
      await old.trigger('click')
      expect(wrapper.find('dialog').exists()).toBe(false)
      await click('添加到共享文件')
      const stale = dialog('共享原文件')
      state.managementId = 'local-3'
      await poll()
      expect(stale.get('[role="alert"]').text()).toContain('重新打开')
      expect(button('确认添加', stale).element.disabled).toBe(true)
      await click('取消', stale)
      expect(requests('save')).toHaveLength(0)
      expect(requests('system')).toHaveLength(1)
      await click('添加到共享文件')
      const form = dialog('共享原文件')
      expect(form.text()).not.toContain('重启')
      expect(form.text()).toContain('默认允许所有登录用户下载')
      await click('确认添加', form)
      expect(payload('save').resources[1]).toEqual({ ...readOnlyFile('C:\\Work\\报告 2.pdf'), accountAccess: { mode: 'all' } })
      expect(requests('start')).toHaveLength(0)
      expect(wrapper.find('[aria-label="待分享文件"]').exists()).toBe(false)
    })

    it('添加别名路径后按同次回执定位规范路径，撤销只移除新增项', async () => {
      state.settings.revision = 'before'
      await openDesk()
      await search().setValue('notes')
      const scrolled = trackRows()
      const inputPath = '/home/alias/'
      const path = '/data/actual'
      const id = 'assigned'
      const original = [...state.settings.resources]
      await (await newDirectory()).setValue(inputPath)
      delayed.save = Promise.resolve(Response.json({ ok: true, added: [{ inputPath, path, id }] }))
      state.settings = { ...state.settings, revision: 'after', resources: [
        { id, path, name: 'alias', type: 'directory', allowUpload: true, allowDownload: false }, ...original,
      ] }
      await click('应用')
      delete delayed.save
      expect(payload('save').resources[2]).toMatchObject({ path: inputPath, id: '' })
      expect(selectedName()).toBe('alias')
      expect(row('alias').text()).toContain(path)
      expect(scrolled[0]).toBe(row('alias').element)
      expect(search().element.value).toBe('')
      await click('撤销添加')
      expect(payload('save', 1)).toMatchObject({ revision: 'after', resources: original })
    })

    it.each([['new', 'new'], ['notes', '']])('手动添加后按名称筛选「%s」，只在必要时清除', async (filter, remaining) => {
      await openDesk()
      await search().setValue(filter)
      await click('按名称排序')
      const scrolled = trackRows()
      await addDirectory('/home/new')
      expect(search().element.value).toBe(remaining)
      expect(selectedName()).toBe('new')
      expect(scrolled[0]).toBe(row('new').element)
      expect(button('按名称排序').attributes('aria-pressed')).toBe('true')
    })

    it.each([['.pdf', ''], ['copies/', 'copies/']])('多文件导入对整批检查筛选「%s」，滚动到第一份而非列表第一行', async (filter, remaining) => {
      afterSave = () => state.settings.resources.reverse()
      await openDesk()
      await search().setValue(filter)
      const scrolled = trackRows()
      const files = [new File(['a'], 'A & B.pdf'), new File(['b'], 'extra.txt')]
      await wrapper.get('main').trigger('drop', { dataTransfer: { files } })
      await click('导入')
      expect(search().element.value).toBe(remaining)
      expect(selectedName()).toBe(files[0].name)
      expect(row(files[1].name).exists()).toBe(true)
      expect(scrolled).toHaveLength(1)
      expect(scrolled[0]).toBe(row(files[0].name).element)
    })

    it('取消导入、忽略右键文件及后续轮询都不改变筛选或把焦点移到列表', async () => {
      system.pendingFile = '/home/notes.txt'
      await openDesk()
      await search().setValue('收件箱')
      const scrolled = trackRows()
      await click('忽略')
      const files = [new File(['a'], 'extra.txt')]
      await wrapper.get('main').trigger('drop', { dataTransfer: { files } })
      await click('取消', dialog('导入文件'))
      search().element.focus()
      state.settings.resources.reverse()
      await poll()
      expect(search().element.value).toBe('收件箱')
      expect(document.activeElement).toBe(search().element)
      expect(scrolled).toHaveLength(0)
      expect(requests('save')).toHaveLength(0)
    })
  })

  it('右键菜单传来的文件必须先手动添加，不能自动保存或启动', async () => {
    system.pendingFile = 'C:\\Work\\example.png'
    await openDesk()
    expect(wrapper.findAll(rows).some(item => item.text().includes('example.png'))).toBe(false)
    await poll()
    expect(requests('system')).toHaveLength(1)
    expect(requests('save')).toHaveLength(0)
    await click('添加到共享文件')
    expect(requests('save')).toHaveLength(1)
    expect(payload('save').resources[2]).toEqual(readOnlyFile('C:\\Work\\example.png'))
    expect(selectedName()).toBe('example.png')
    expect(requests('start')).toHaveLength(0)
    expect(requests('link')).toHaveLength(0)
  })

  it('仅在打开传输列表时轮询；检查版本和取消传输都需手动触发', async () => {
    state.running = true
    state.active = 1
    transfers[0].averageBps = 5
    await openDesk()
    expect(requests('transfers')).toHaveLength(0)
    const trigger = button('传输')
    await press(trigger)
    const item = dialog('传输').get(transfer)
    expect(item.text()).toContain('a.txt')
    expect(item.text()).toContain('50%')
    expect(item.text()).toContain('平均 5 B/s · 预计还需 2 秒')
    const progress = item.get('progress')
    expect(progress.attributes('value')).toBe('10')
    expect(progress.attributes('max')).toBe('20')
    expect(nameOf(progress.element)).toBe('传输进度')
    const cancel = button('取消此项传输', item)
    const fileName = item.get('strong[id]')
    expect(fileName.text()).toBe('a.txt')
    expect(cancel.attributes('aria-describedby')).toBe(fileName.attributes('id'))
    await press(cancel)
    expect(dialog('取消传输？').text()).toContain('a.txt')
    expect(dialog('取消传输？').text()).toContain('将尝试停止上传。未完成的文件需要重新上传。')
    await click('继续传输', dialog('取消传输？'))
    await click('取消此项传输')
    expect(requests('cancel')).toHaveLength(0)
    await click('确认取消', dialog('取消传输？'))
    expect(payload('cancel')).toEqual({ id: 't' })
    await click('关闭', dialog('传输'))
    expect(document.activeElement).toBe(trigger.element)
    const count = requests('transfers').length
    await vi.advanceTimersByTimeAsync(6100)
    expect(requests('transfers')).toHaveLength(count)
    expect(requests('update')).toHaveLength(0)
    await click('检查更新')
    expect(requests('update')).toHaveLength(1)
    expect(dialog('检查更新').get('a').attributes('href')).toBe('https://example.org/v2')
  })

  it('传输读取失败不显示空列表，未知总量不伪造进度，成功返回空列表才显示空态', async () => {
    state.running = true
    transfers[0].total = 0
    transfers[0].cancellable = false
    const empty = '[data-testid="host-transfers-empty"]'
    delayed.transfers = Promise.resolve(Response.json({ error: '读取失败' }, { status: 500 }))
    await openDesk()
    await click('传输')
    expect(dialog('传输').get('[role="alert"]').text()).toContain('读取失败')
    expect(wrapper.find(empty).exists()).toBe(false)
    delete delayed.transfers
    await vi.advanceTimersByTimeAsync(2100)
    const item = dialog('传输').get(transfer)
    expect(item.get('progress').attributes('value')).toBeUndefined()
    expect(item.findAll('button').some(b => nameOf(b.element) === '取消此项传输')).toBe(false)
    transfers = []
    await vi.advanceTimersByTimeAsync(2100)
    expect(wrapper.get(empty).text()).toBe('暂无传输任务')
    expect(wrapper.find(transfer).exists()).toBe(false)
  })

  it('有任务时先确认，取消无副作用；立即停止只发强停命令', async () => {
    state.running = true
    state.active = 1
    await openDesk()
    await click('停止共享')
    await dialog('停止共享？').trigger('cancel')
    await flushPromises()
    expect(requests('stop')).toHaveLength(0)
    expect(requests('stop-now')).toHaveLength(0)
    await click('停止共享')
    await click('立即停止', dialog('停止共享？'))
    expect(requests('stop')).toHaveLength(0)
    expect(requests('stop-now')).toHaveLength(1)
    expect(wrapper.find(mainQR).exists()).toBe(false)
    expect(button('开启共享').element.disabled).toBe(false)
  })

  it('立即停止后仍有传输计数，命令返回、状态轮询和随后退出都不承诺等传输完成', async () => {
    const finishStop = holdRequest('stop-now')
    state.running = true
    state.active = 1
    await openDesk()
    await click('停止共享')
    await click('立即停止', dialog('停止共享？'))
    expect(dialog('停止共享？').get('[role="status"]').text()).toBe('正在停止共享')
    expect(wrapper.get('.hd-access h3').text()).toBe('正在停止共享')
    state.running = false
    state.stopping = true
    state.managementId = ''
    finishStop(Response.json({ ok: true }))
    await flushPromises()
    await poll()
    expect(wrapper.get('[data-testid="host-draining"]').text()).toBe('正在停止共享')
    expect(button('立即停止共享').element.disabled).toBe(true)
    await click('查看传输')
    expect(dialog('传输').get('[data-testid="host-draining"]').text()).toBe('正在停止共享')
    expect(button('立即停止共享', dialog('传输')).element.disabled).toBe(true)
    await click('关闭', dialog('传输'))
    const finishQuit = holdRequest('quit')
    await click('退出程序')
    expect(dialog('退出文件传输台？').text()).toContain('共享停止后将退出程序。')
    await click('确认退出')
    expect(button('立即停止并退出', dialog('传输')).element.disabled).toBe(true)
    expect(wrapper.text()).not.toContain('正在等待传输完成')
    finishQuit(Response.json({ ok: true }))
    await flushPromises()
  })

  it('收到外部停止快照时，只有明确等待且仍有传输才显示等待，强停后旧快照不能恢复提示', async () => {
    state.stopping = true
    state.active = 1
    await openDesk()
    const status = () => wrapper.get('[data-testid="host-draining"]').text()
    expect(status()).toBe('正在停止共享')
    state.waitingForTransfers = true
    await poll()
    expect(status()).toBe('正在等待传输完成')
    await click('查看传输')
    expect(status()).toBe('正在等待传输完成')
    const finishStop = holdRequest('stop-now')
    await click('立即停止共享', dialog('传输'))
    expect(status()).toBe('正在停止共享')
    expect(wrapper.get('.hd-access h3').text()).toBe('正在停止共享')
    finishStop(Response.json({ ok: true }))
    await flushPromises()
    await poll()
    expect(status()).toBe('正在停止共享')
    expect(button('立即停止共享', dialog('传输')).element.disabled).toBe(true)
    await click('关闭', dialog('传输'))
    expect(status()).toBe('正在停止共享')
    expect(button('立即停止共享').element.disabled).toBe(true)

    state.stopping = false
    state.running = true
    state.managementId = 'next'
    await poll()
    state.stopping = true
    state.running = false
    state.managementId = ''
    await poll()
    expect(status()).toBe('正在等待传输完成')
    state.active = 0
    await poll()
    expect(status()).toBe('正在停止共享')
    state.waitingForTransfers = false
    state.active = 1
    await poll()
    expect(status()).toBe('正在停止共享')
  })

  it('普通强停断线后，无管理 ID 的新快照确认仍在等待，提示重试而非仍然失联', async () => {
    const failStop = holdRequest('stop-now')
    state.stopping = true
    state.waitingForTransfers = true
    state.active = 1
    await openDesk()
    await click('查看传输')
    const reads = requests('state').length
    await click('立即停止共享', dialog('传输'))
    expect(button('立即停止共享', dialog('传输')).element.disabled).toBe(true)
    failStop(Promise.reject(new TypeError('offline')))
    await flushPromises()
    expect(requests('state')).toHaveLength(reads + 1)
    expect(wrapper.get('[data-testid="host-draining"]').text()).toBe('正在等待传输完成')
    expect(dialog('传输').get('[role="alert"]').text()).toBe('无法确认停止请求是否生效，请重试。')
    expect(button('立即停止共享', dialog('传输')).element.disabled).toBe(false)
    delete delayed['stop-now']
    await click('立即停止共享', dialog('传输'))
    expect(requests('stop-now')).toHaveLength(2)
    await click('关闭', dialog('传输'))
    expect(button('开启共享').element.disabled).toBe(false)
  })

  it('强停回复丢失但回读已停止，关闭旧确认框并允许再次开启', async () => {
    state.running = true
    state.active = 1
    const loseReply = holdRequest('stop-now')
    await openDesk()
    await click('停止共享')
    await click('立即停止', dialog('停止共享？'))
    state.running = false
    state.active = 0
    state.managementId = 'stopped'
    loseReply(Promise.reject(new TypeError('offline')))
    await flushPromises()
    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    await click('开启共享')
    expect(requests('start')).toHaveLength(1)
    expect(requests('stop-now')).toHaveLength(1)
  })

  it('强停回复丢失后仍在清理，传输面板显示空列表而非失联提示', async () => {
    state.stopping = true
    state.waitingForTransfers = true
    state.active = 1
    const loseReply = holdRequest('stop-now')
    await openDesk()
    await click('查看传输')
    await click('立即停止共享', dialog('传输'))
    state.waitingForTransfers = false
    state.active = 0
    transfers = []
    loseReply(Promise.reject(new TypeError('offline')))
    await flushPromises()
    expect(dialog('传输').get('[data-testid="host-draining"]').text()).toBe('正在停止共享')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    await poll()
    expect(dialog('传输').get('[data-testid="host-transfers-empty"]').text()).toBe('暂无传输任务')
    expect(requests('stop-now')).toHaveLength(1)
  })

  it('强停断线后回读原服务仍在运行，允许手动重试，不再提示失联', async () => {
    state.running = true
    state.active = 1
    const failStop = holdRequest('stop-now')
    await openDesk()
    await click('停止共享')
    await click('立即停止', dialog('停止共享？'))
    failStop(Promise.reject(new TypeError('offline')))
    await flushPromises()
    const prompt = dialog('停止共享？')
    expect(prompt.get('[role="alert"]').text()).toBe('无法确认停止请求是否生效，请重试。')
    expect(button('立即停止', prompt).element.disabled).toBe(false)
    expect(requests('stop-now')).toHaveLength(1)
  })

  it('强停断线后等待回读期间收到其他操作错误，恢复连接时不覆盖它', async () => {
    state.running = true
    state.active = 1
    const reveal = holdRequest('reveal')
    const failStop = holdRequest('stop-now')
    await openDesk()
    await click('打开文件夹', row('收件箱'))
    await click('停止共享')
    await click('立即停止', dialog('停止共享？'))
    const read = holdRequest('state')
    failStop(Promise.reject(new TypeError('offline')))
    await flushPromises()
    reveal(Response.json({ error: '无法打开文件夹。' }, { status: 409 }))
    await flushPromises()
    read(Response.json({ ...state, running: false, stopping: true, waitingForTransfers: true, managementId: undefined }))
    await flushPromises()
    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(wrapper.get('[role="alert"]').text()).toBe('无法打开文件夹。')
    expect(requests('stop-now')).toHaveLength(1)
  })

  it('普通强停收到明确拒绝，回读仍等待也不改写服务端原因', async () => {
    state.stopping = true
    state.waitingForTransfers = true
    state.active = 1
    await openDesk()
    delayed['stop-now'] = Promise.resolve(Response.json({ error: '请求格式有误。' }, { status: 400 }))
    await click('立即停止共享')
    expect(wrapper.get('[data-testid="host-draining"]').text()).toBe('正在等待传输完成')
    expect(wrapper.get('[role="alert"]').text()).toBe('请求格式有误。')
    expect(button('立即停止共享').element.disabled).toBe(false)
  })

  it.each([true, false])('强停和回读都断线时不沿用旧进度，重新连接后按新快照显示（等待：%s）', async waiting => {
    state.stopping = true
    state.waitingForTransfers = true
    state.active = 1
    const failStop = holdRequest('stop-now')
    await openDesk()
    await click('立即停止共享')
    const failRead = holdRequest('state')
    failStop(Promise.reject(new TypeError('offline')))
    await flushPromises()
    failRead(Promise.reject(new TypeError('offline')))
    await flushPromises()
    expect(wrapper.get('[data-testid="host-draining"]').text()).toBe('暂时无法确认停止进度')
    expect(wrapper.get('[role="alert"]').text()).toContain('无法连接本机程序')
    delete delayed.state
    state.waitingForTransfers = waiting
    await click('重试')
    expect(wrapper.get('[data-testid="host-draining"]').text()).toBe(waiting ? '正在等待传输完成' : '正在停止共享')
    if (waiting) expect(wrapper.get('[role="alert"]').text()).toBe('无法确认停止请求是否生效，请重试。')
    else expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(requests('stop-now')).toHaveLength(1)
  })

  it('从停止确认框强停后失联，不再用原传输计数说明当前操作', async () => {
    state.running = true
    state.active = 1
    await openDesk()
    await click('停止共享')
    const failStop = holdRequest('stop-now')
    delayed.state = Promise.resolve(Response.json({ error: '无法读取共享状态。' }, { status: 503 }))
    await click('立即停止', dialog('停止共享？'))
    failStop(Promise.reject(new TypeError('offline')))
    await flushPromises()
    const prompt = dialog('停止共享？')
    expect(prompt.get('[role="status"]').text()).toBe('暂时无法确认停止进度')
    expect(prompt.text()).not.toContain('会中断 1 项传输')
    expect(prompt.get('[role="alert"]').text()).toBe('无法读取共享状态。')
    expect(requests('stop-now')).toHaveLength(1)
  })

  it('手动等待在请求期间及服务确认后均有反馈，可打开传输并取消任务', async () => {
    const finishStop = holdRequest('stop')
    state.running = true
    state.active = 1
    await openDesk()
    await click('停止共享')
    await click('等待传输完成', dialog('停止共享？'))
    expect(dialog('停止共享？').get('[role="status"]').text()).toBe('正在等待传输完成')
    expect(wrapper.get('.hd-access h3').text()).toBe('正在等待传输完成')
    state.running = false
    state.stopping = true
    state.waitingForTransfers = true
    state.managementId = ''
    finishStop(Response.json({ ok: true }))
    await flushPromises()
    expect(requests('stop')).toHaveLength(1)
    expect(requests('stop-now')).toHaveLength(0)
    expect(wrapper.find(mainQR).exists()).toBe(false)
    expect(wrapper.get('[data-testid="host-draining"]').text()).toBe('正在等待传输完成')
    expect(button('立即停止共享').element.disabled).toBe(false)
    await click('传输')
    expect(dialog('传输').get('[data-testid="host-draining"]').text()).toBe('正在等待传输完成')
    expect(button('立即停止共享', dialog('传输')).element.disabled).toBe(false)
    await click('取消此项传输')
    await click('确认取消', dialog('取消传输？'))
    expect(payload('cancel')).toEqual({ id: 't' })
    await click('关闭', dialog('传输'))
    state.waitingForTransfers = false
    await poll()
    expect(wrapper.get('[data-testid="host-draining"]').text()).toBe('正在停止共享')
    state.stopping = false
    state.active = 0
    await vi.advanceTimersByTimeAsync(900)
    expect(button('开启共享').element.disabled).toBe(false)
    expect(sessionStorage.length).toBe(1)
  })

  it.each([
    ['请求超时', 408, { error: '请求超时，请重新生成。' }],
    ['连接提前关闭', 499, { error: '连接已关闭，请重新生成。' }],
    ['服务端异常', 503, { error: '操作失败，请重新生成。' }],
    ['缺少路径', 200, {}],
    ['不是字符串', 200, { path: ['/share/share-token'] }],
    ['无效路径', 200, { path: '/share/..' }],
  ] as const)('签发后%s：关闭生成表单，引导到实际的链接管理入口', async (_, status, result) => {
    state.running = true
    delayed.link = Promise.resolve(Response.json(result, { status }))
    await openDesk()
    await issue('notes.txt', '下载')
    expect(wrapper.find('dialog').exists()).toBe(false)
    expectNoTemporaryLink()
    const alert = wrapper.get('[role="alert"]').text()
    expect(alert).toContain('未能确认临时链接是否已创建')
    expect(alert).toContain('「链接」')
    expect(alert).not.toMatch(/重新生成|创建失败/)
    await poll()
    expect(wrapper.get('[role="alert"]').text()).toBe(alert)
    await click('链接')
    expect(dialog('链接').exists()).toBe(true)
    expect(requests('links?managementId=generation-1')).toHaveLength(1)
    expect(requests('link')).toHaveLength(1)
  })

  it('收到有效路径后核对状态时断线，恢复连接后也不展示未确认的链接', async () => {
    state.running = true
    await openDesk()
    afterLink = () => { delayed.state = Promise.resolve(Response.json({}, { status: 503 })) }
    await issue('收件箱', '收件')
    expectNoTemporaryLink()
    expect(wrapper.get('[role="alert"]').text()).toContain('未能确认临时链接是否已创建')
    delete delayed.state
    await poll()
    expect(wrapper.get('[role="alert"]').text()).toContain('「链接」')
    expectNoTemporaryLink()
    expect(toDataURL).not.toHaveBeenCalledWith(`${origin}/share/share-token`, expect.anything())
    expect(requests('link')).toHaveLength(1)
  })

  it('明确拒绝签发时保留原错误和表单，不提示检查已创建的链接', async () => {
    state.running = true
    delayed.link = Promise.resolve(Response.json({ error: '可用次数超出上限。' }, { status: 409 }))
    await openDesk()
    await issue('notes.txt', '下载')
    expect(dialog('临时下载链接').get('[role="alert"]').text()).toBe('可用次数超出上限。')
    expectNoTemporaryLink()
    expect(requests('link')).toHaveLength(1)
  })

  it('签发过程中服务代际更替，即使资源和地址相同也拒绝展示旧链接', async () => {
    state.running = true
    await openDesk()
    afterLink = () => { state.managementId = 'generation-2' }
    await issue('notes.txt', '下载')
    expect(payload('link').managementId).toBe('generation-1')
    expect(wrapper.get('[role="alert"]').text()).toContain('未能确认临时链接是否已创建')
    expectNoTemporaryLink()
    expect(selectedName()).toBeNull()
    await issue('notes.txt', '下载')
    expect(payload('link', 1).managementId).toBe('generation-2')
    expect(wrapper.find(linkQR).exists()).toBe(true)
  })

  describe('主控操作提示', () => {
    it('系统直接发送的文件没有逐字节进度，不显示虚假的 0%', async () => {
      state.running = true
      state.active = 1
      transfers = [{ id: 'dl', direction: 'download', fileName: 'dl.txt', bytes: 0, total: 4096, bestEffort: true, cancellable: false }]
      await openDesk()
      await click('传输')
      const item = dialog('传输').get(transfer)
      expect(item.text()).toContain('正在发送 · 本次传输 4.0 KB')
      expect(item.text()).not.toContain('0%')
      expect(item.get('progress').attributes('value')).toBeUndefined()
    })

    it('同一目录下按相对路径和编号区分下载链接，确认撤销时仍对应所选记录', async () => {
      state.running = true
      state.settings.resources[0].allowDownload = true
      const endpoint = 'links?managementId=generation-1'
      const path = `报告/${'a'.repeat(100)}  定稿.pdf`
      const link = { type: 'download', dirId: 'inbox', path, maxUses: 1, uses: 0, expiresAt: null,
        valid: true, revoked: false, reason: '', token: 'private-token', url: '/share/private-token' }
      delayed[endpoint] = Promise.resolve(Response.json({ items: [
        { ...link, id: 11, path: '草稿/定稿.pdf' }, { ...link, id: 12 }, { ...link, id: 13 },
      ] }))
      await openDesk()
      await click('链接')
      const list = dialog('链接').findAll('li')
      expect(list.map(entry => entry.get('.hd-link-path').text())).toEqual(['草稿/定稿.pdf', path, path])
      for (const [index, entry] of list.entries()) {
        const id = button('撤销链接', entry).attributes('aria-describedby')
        expect(entry.get(`#${id} strong`).text()).toBe(`收件箱 · 下载 #${11 + index}`)
        expect(entry.get(`#${id} .hd-link-path`).text()).toBe(index ? path : '草稿/定稿.pdf')
      }
      await click('撤销链接', list[1])
      const confirm = dialog('撤销链接？')
      const target = button('确认撤销', confirm).attributes('aria-describedby')
      expect(confirm.get(`#${target} strong`).text()).toBe('收件箱 · 下载 #12')
      expect(confirm.get(`#${target} .hd-link-path`).text()).toBe(path)
      expect(dialog('链接').html()).not.toMatch(/private-token|\/home\/inbox/)
      delayed[endpoint] = Promise.resolve(Response.json({ items: [] }))
      await click('确认撤销', confirm)
      expect(payload('revoke?managementId=generation-1')).toEqual({ id: 12 })
    })

    it('仅已撤销的链接隐藏撤销按钮，状态、对象和到期时间可供读屏识别', async () => {
      state.running = true
      const endpoint = 'links?managementId=generation-1'
      const expiresAt = '2026-02-01T12:00:00Z'
      const link = { type: 'download', dirId: 'notes', path: '', maxUses: 2, uses: 1, expiresAt, valid: false, revoked: false }
      delayed[endpoint] = Promise.resolve(Response.json({ items: [
        { ...link, id: 1, reason: '', valid: true, type: 'upload', dirId: 'inbox', expiresAt: null },
        { ...link, id: 2, reason: 'expired' },
        { ...link, id: 3, reason: 'exhausted', uses: 2, expiresAt: null },
        { ...link, id: 4, reason: 'unknown', path: '/home/private/notes.txt' },
        { ...link, id: 5, reason: 'revoked', revoked: true, path: 'C:\\private\\notes.txt' },
      ] }))
      await openDesk()
      await click('链接')
      const list = dialog('链接').findAll('li')
      const due = `${formatDate(expiresAt)} 到期`
      const statuses = ['有效', '已过期', '次数已用尽', '暂不可用', '已撤销']
      expect(list).toHaveLength(statuses.length)
      for (const [i, entry] of list.entries()) {
        expect(entry.text()).toContain(statuses[i])
        expect(entry.find('.hd-link-path').exists()).toBe(false)
        expect(entry.text()).not.toContain('private')
        if (i === 4) {
          expect(entry.find('button').exists()).toBe(false)
          continue
        }
        const id = button('撤销链接', entry).attributes('aria-describedby')
        const description = document.getElementById(id ?? '')?.textContent
        expect(description).toContain(i === 0 ? '收件箱 · 收件' : 'notes.txt · 下载')
        expect(description).toContain(i % 2 === 0 ? '无到期时间' : due)
      }
      await click('撤销链接', list[0])
      expect(dialog('撤销链接？').get('#hd-confirm-target strong').text()).toBe('收件箱 · 收件 #1')
      expect(dialog('撤销链接？').find('.hd-link-path').exists()).toBe(false)
      expect(dialog('撤销链接？').text()).toContain('正在上传的文件可能无法保存')
      expect(dialog('撤销链接？').text()).not.toContain('下载链接')
      await click('取消', dialog('撤销链接？'))
      await click('撤销链接', list[1])
      expect(dialog('撤销链接？').text()).toContain(due)
      await click('取消', dialog('撤销链接？'))
      expect(requests('revoke?managementId=generation-1')).toHaveLength(0)
      await click('撤销链接', list[2])
      const confirm = dialog('撤销链接？')
      expect(confirm.text()).toContain('原分享链接和此前通过它生成的下载链接都将失效')
      expect(confirm.text()).toContain('已开始的下载可继续，但中断后无法续传')
      const desc = document.getElementById(button('确认撤销', confirm).attributes('aria-describedby') ?? '')
      expect(desc?.textContent).toContain('notes.txt · 下载')
      expect(desc?.textContent).toContain('无到期时间')
      delayed[endpoint] = Promise.resolve(Response.json({ items: [{ ...link, id: 3, reason: 'revoked', revoked: true }] }))
      await click('确认撤销', confirm)
      expect(payload('revoke?managementId=generation-1')).toEqual({ id: 3 })
      expect(dialog('链接').get('li').text()).toContain('已撤销')
      expect(dialog('链接').get('li').find('button').exists()).toBe(false)
    })

    it('待审批的账号确认批准，已停用账号仍可启用；无名称会话不猜测身份', async () => {
      state.running = true
      state.settings = server
      const endpoint = 'accounts?managementId=generation-1&page=1'
      delayed[endpoint] = Promise.resolve(Response.json({ page: 1, total: 2, users: [
        { id: 10, username: 'review', status: 'pending' }, { id: 12, username: 'other', status: 'disabled' },
      ] }))
      await openDesk()
      await click('账号')
      await click('启用')
      await click('取消', dialog('启用账号'))
      await click('批准')
      const confirm = dialog('批准注册？')
      expect(confirm.text()).toContain('review')
      expect(confirm.text()).not.toContain('启用')
      delete delayed[endpoint]
      await click('确认批准', confirm)
      expect(payload('account?managementId=generation-1')).toEqual({ action: 'enable', id: 10 })
      await click('关闭', dialog('账号'))
      delayed['activity?managementId=generation-1'] = Promise.resolve(Response.json({
        sessions: [{}, { name: '   ' }, { name: 'reader' }],
        events: [{ action: 'token_create', actionLabel: '创建分享链接', detail: 'notes.txt' }],
      }))
      await click('近期访问')
      expect(dialog('近期访问').text()).toContain('创建分享链接')
      expect(dialog('近期访问').text()).not.toContain('token_create')
      expect(dialog('近期访问').findAll('li strong').map(entry => entry.text())).toEqual(['未命名会话', '未命名会话', 'reader'])
    })

    it.each([
      ['127.0.0.1', loopback],
      ['::ffff:127.0.0.1', 'http://[::ffff:7f00:1]:17878'],
      ['0.0.0.0', ''],
    ])('仅本机或无地址可直达网络设置，不显示扫码提示（%s）', async (ip, url) => {
      const local = !!url
      state.settings.autoHost = !local
      state.settings.host = ip
      state.interfaces = local ? [ip] : []
      state.addresses = local ? [url] : []
      await openDesk()
      expect(wrapper.get('.hd-access h3').text()).toBe(local ? '开启后仅本机可访问' : '暂无可用地址')
      await click('设置')
      await click('访问方式')
      expect(dialog('设置').text()).not.toContain('同一网络')
      if (local) expect(dialog('设置').text()).toContain('保存并开启共享后，仅本机可访问，无需密码。')
      await click('取消')
      await click('开启共享')
      expect(wrapper.get('.hd-access h3').text()).toBe(local ? '仅本机可访问' : '暂无可用地址')
      expect(wrapper.get('.hd-access').text()).not.toContain('扫码')
      expect(toDataURL).not.toHaveBeenCalled()
      await click('网络设置')
      expect(button('网络', dialog('设置')).attributes('aria-pressed')).toBe('true')
      expect(toggle('自动选择网络').element.checked).toBe(!local)
      expect(requests('save')).toHaveLength(0)
    })

    it('运行中改为仅本机和无需密码，保存前只预告新设置，不覆盖当前共享地址', async () => {
      state.running = true
      state.settings.access = 'password'
      await openDesk()
      await click('设置')
      await press(toggle('自动选择网络'))
      await field('本机 IP 地址').setValue('127.0.0.1')
      await click('访问方式')
      await press(radio('无需密码'))
      expect(dialog('设置').text()).toContain('保存后，仅本机可访问，无需密码。')
      await click('取消')
      expect(requests('save')).toHaveLength(0)
      expect(wrapper.get(address).text()).toBe(origin)
      expect(state.settings.access).toBe('password')
    })

    it('上传权限取决于可用共享文件夹，收件箱只列出默认文件夹', async () => {
      state.settings.resources[0].disabled = true
      await openDesk()
      await click('设置')
      await click('访问方式')
      expect(dialog('设置').text()).toContain('访客暂时无法上传')
      await click('取消')
      state.settings.resources.push({ ...state.settings.resources[0], id: 'other', name: '资料', path: '/home/other', disabled: false })
      await poll()
      await click('设置')
      await click('访问方式')
      expect(dialog('设置').text()).toContain('保存并开启共享后，访客无需密码即可访问。')
      expect(dialog('设置').text()).toContain('访客只能向允许上传的文件夹发送文件。')
      await click('取消')
      delayed.inbox = Promise.resolve(Response.json({ path: state.inbox, items: [] }))
      await click('收件箱', wrapper.get('[role="group"][aria-label="文件与传输"]'))
      expect(dialog('收件箱').text()).toContain(state.inbox)
      expect(dialog('收件箱').text()).toContain('不含子文件夹')
      expect(dialog('收件箱').text()).toContain('收件箱顶层暂无文件')
      expect(dialog('收件箱').text()).toContain('上传到其他共享文件夹')
    })

    it.each(['访问密码', '管理员密码', '访客密码'])('%s 区分空值、纯空格与 UTF-8 字节超限，不改写有效密码', async label => {
      if (label !== '访问密码') state.settings = server
      await openDesk()
      await click('设置')
      await click('访问方式')
      if (label === '访问密码') await press(radio('访问密码'))
      else await press(toggle(label === '管理员密码' ? '允许浏览器登录管理员账号' : '允许访客访问'))
      for (const [value, reason] of [['', `请输入${label}`], ['\t　 ', `${label}不能只包含空白字符`], ['字'.repeat(342), `${label}不能超过 1024 字节`]]) {
        await field(label).setValue(value)
        await click('保存设置')
        expect(dialog('设置').get('[role="alert"]').text()).toContain(reason)
        expect(requests('save')).toHaveLength(0)
      }
      await field(label).setValue(' 1 ')
      await click('保存设置')
      const key = label === '访问密码' ? 'accessPassword' : label === '访客密码' ? 'guestPassword' : 'password'
      expect(payload('save')[key]).toBe(' 1 ')
    })

    it('普通账号保留原有空格策略，空值和过长密码分别提示', async () => {
      state.settings = server
      state.managementId = 'stopped'
      await openDesk()
      await click('账号')
      await click('新建账号')
      const form = dialog('新建账号')
      await field('账号').setValue('reader')
      await click('新建账号', form)
      expect(form.get('[role="alert"]').text()).toContain('请输入密码')
      await field('密码').setValue('字'.repeat(342))
      await click('新建账号', form)
      expect(form.get('[role="alert"]').text()).toContain('密码不能超过 1024 字节')
      expect(requests('account?managementId=stopped')).toHaveLength(0)
      await field('密码').setValue('  ')
      expect(form.text()).toContain('密码只包含空白字符')
      await click('新建账号', form)
      expect(payload('account?managementId=stopped').password).toBe('  ')
    })
  })

  it('管理面板按打开时的服务代际请求，换代后旧响应不能污染新会话', async () => {
    state.running = true
    state.settings = server
    state.adminConfigured = true
    const first = 'messages?managementId=generation-1'
    const second = 'messages?managementId=generation-2'
    const finish = holdRequest(first)
    await openDesk()
    await click('消息')
    dialog('消息')
    expect(requests(first)).toHaveLength(1)
    state.managementId = 'generation-2'
    await poll()
    expect(requests(second)).toHaveLength(0)
    if (wrapper.find('dialog').exists()) await click('关闭', dialog('消息'))
    await click('消息')
    expect(requests(second)).toHaveLength(1)
    expect(dialog('消息').text()).toContain('消息来自 generation-2')
    finish(Response.json({ items: [{ id: 1, body: '旧会话私信', mine: true, author: 'admin', createdAt: '2026-01-01T00:00:00Z' }] }))
    await flushPromises()
    expect(dialog('消息').text()).not.toContain('旧会话私信')
    expect(dialog('消息').text()).toContain('消息来自 generation-2')
  })

  it('目录不发下载票；密码只限制非空及 UTF-8 字节上限，路径必须为绝对路径', () => {
    expect(shareKind({ ...state.settings.resources[0], allowUpload: false, allowDownload: true })).toBeNull()
    expect(validPassword('')).toBe(false)
    expect(validPassword('  ')).toBe(false)
    expect(validPassword(' 1 ')).toBe(true)
    expect(validPassword('1234')).toBe(true)
    expect(validPassword('字'.repeat(341) + 'a')).toBe(true)
    expect(validPassword('字'.repeat(341) + 'ab')).toBe(false)
    expect(['C:\\Files', '/home/files', '\\\\pc\\share'].every(isAbsolutePath)).toBe(true)
    expect(isAbsolutePath('../file.txt')).toBe(false)
  })
})
