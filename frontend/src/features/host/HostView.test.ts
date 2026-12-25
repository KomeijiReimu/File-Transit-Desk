import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toDataURL } from 'qrcode'
import HostView from '@/views/HostView.vue'
import type { HostState, SaveRequest, Settings, SystemInfo } from './control'
import { isAbsolutePath, readOnlyFile, shareKind, validAdminPassword } from './sharing'

vi.mock('qrcode', () => ({ toDataURL: vi.fn(async () => 'data:image/png;base64,qr') }))

const origin = 'http://192.168.1.9:17878'
let wrapper: VueWrapper
let state: HostState
let server: Settings
let system: SystemInfo
let calls: { endpoint: string; request: RequestInit }[]
let saveError = ''
const requests = (name: string) => calls.filter(call => call.endpoint === name)
const payload = (name: string) => JSON.parse(requests(name)[0].request.body as string)

function fixture(endpoint: string, request: RequestInit) {
  calls.push({ endpoint, request })
  switch (endpoint) {
    case 'exchange': return Response.json({ session: 'session-for-tab' })
    case 'state': return Response.json(state)
    case 'system': return Response.json(system)
    case 'profile?mode=server': return Response.json(server)
    case 'profile?mode=quick': return Response.json(state.settings)
    case 'start': state.running = true; break
    case 'stop': state.running = false; break
    case 'save': {
      if (saveError) return Response.json({ error: saveError }, { status: 409 })
      const { mode, host, port, username, resources } = JSON.parse(request.body as string) as SaveRequest
      state.settings = { mode, host, port, username, resources: resources.map((r, i) => ({ ...r, id: r.id || `new${i}` })) }
      break
    }
    case 'pick': return Response.json({ path: '/home/slides.pdf' })
    case 'link': return Response.json({ path: '/share/share-token' })
    case 'transfers': return Response.json({ items: [{ id: 't', direction: 'upload', fileName: 'a.txt', bytes: 10, total: 20, cancellable: true }] })
    case 'update': return Response.json({ version: 'v2', url: 'https://example.org/v2', current: false })
    case 'import?name=A%20%26%20B.pdf': return Response.json({ path: '/data/copies/123.pdf' })
  }
  return Response.json({ ok: true })
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  sessionStorage.clear()
  history.replaceState({ current: '/control#key=once' }, '', '/control#key=once')
  state = {
    settings: {
      mode: 'quick', host: '192.168.1.9', port: 17878, username: 'admin',
      resources: [
        { id: 'inbox', name: '收件箱', type: 'directory', path: '/home/inbox', allowUpload: true, allowDownload: false },
        { ...readOnlyFile('/home/notes.txt'), id: 'notes' },
      ],
    },
    active: 0, running: false, stopping: false, addresses: [origin], interfaces: ['127.0.0.1', '192.168.1.9'],
    inbox: '/home/inbox', adminConfigured: false, guestEnabled: false,
  }
  server = { ...state.settings, mode: 'server', resources: [{ ...readOnlyFile('/home/server.txt'), id: 'long' }] }
  system = { autostart: false, autostartSupported: true, contextMenu: false, contextMenuSupported: true, platform: 'windows', version: 'v1' }
  calls = []
  saveError = ''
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
  wrapper = mount(HostView, { attachTo: document.body })
  return flushPromises()
}

async function click(text: string) {
  const button = wrapper.findAll('button').find(button => button.text() === text)
  if (!button) throw new Error(`找不到按钮：${text}`)
  await button.trigger('click')
  await flushPromises()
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
    await click('退出程序')
    await wrapper.get('dialog .hd-stop').trigger('click')
    await flushPromises()
    expect(sessionStorage.length).toBe(0)
    expect(wrapper.text()).toContain('程序已退出')
  })

  it('启动后只为当前项生成一次链接；切换和停服立即撤下二维码', async () => {
    state.settings.host = '127.0.0.1'
    await openDesk()
    expect(toDataURL).not.toHaveBeenCalled()
    await wrapper.get('select[aria-label="选择局域网 IP"]').setValue('192.168.1.9')
    await click('保存并启动')
    expect(payload('save').host).toBe('192.168.1.9')
    expect(payload('link')).toEqual({ id: 'inbox', kind: 'upload' })
    expect(toDataURL).toHaveBeenCalledWith(`${origin}/share/share-token`, expect.objectContaining({ margin: 4 }))
    expect(wrapper.get('button[aria-label="服务设置"]').attributes('disabled')).toBeDefined()
    await vi.advanceTimersByTimeAsync(6100)
    expect(requests('link')).toHaveLength(1)
    await wrapper.findAll('.hd-resource')[1].trigger('click')
    expect(wrapper.find('.hd-code').exists()).toBe(false)
    await click('生成下载链接')
    expect(JSON.parse(requests('link')[1].request.body as string)).toEqual({ id: 'notes', kind: 'download' })
    await click('停止共享')
    expect(wrapper.find('.hd-code').exists()).toBe(false)
  })

  it('绑定所有网卡时不预选地址，也不暴露空白分享链接', async () => {
    state.settings.host = '0.0.0.0'
    state.addresses.unshift('http://127.0.0.1:17878')
    await openDesk()
    await click('开始共享')
    expect(requests('link')).toHaveLength(0)
    expect(wrapper.find('.hd-url-actions').exists()).toBe(false)
    await wrapper.get('select[aria-label="本机地址"]').setValue(origin)
    await click('生成收件链接')
    expect(wrapper.find('.hd-code').exists()).toBe(true)
    await wrapper.get('select[aria-label="本机地址"]').setValue('http://127.0.0.1:17878')
    expect(wrapper.find('.hd-code').exists()).toBe(false)
    expect(wrapper.get('#hd-access-title').text()).toBe('仅本机可访问')
    expect(wrapper.get('.hd-caption h3').text()).toBe('收件链接已生成')
    await wrapper.get('select[aria-label="本机地址"]').setValue(origin)
    await flushPromises()
    expect(wrapper.find('.hd-device').exists()).toBe(false)
    expect(wrapper.get('.hd-code img').attributes('alt')).toBe('临时收件二维码')
  })

  it('仅本机共享在启动和生成链接后切换状态，不显示回环二维码', async () => {
    state.settings.host = '127.0.0.1'
    state.addresses = ['http://127.0.0.1:17878']
    await openDesk()
    expect(wrapper.find('.hd-orbit').exists()).toBe(true)
    await click('开始共享')
    expect(wrapper.get('#hd-access-title').text()).toBe('仅本机可访问')
    expect(wrapper.find('.hd-orbit').exists()).toBe(false)
    expect(requests('link')).toHaveLength(0)
    await click('生成收件链接')
    expect(wrapper.get('.hd-caption h3').text()).toBe('收件链接已生成')
    expect(wrapper.get('.hd-link-target').text()).toBe('收件箱')
    expect(wrapper.get('.hd-url-actions').text()).toContain('复制链接')
    await wrapper.findAll('.hd-resource')[1].trigger('click')
    expect(wrapper.find('.hd-link-target').exists()).toBe(false)
    await click('生成下载链接')
    expect(wrapper.get('.hd-caption h3').text()).toBe('下载链接已生成')
    expect(wrapper.get('.hd-link-target').text()).toBe('notes.txt')
    expect(wrapper.html()).not.toContain('share-token')
    expect(toDataURL).not.toHaveBeenCalled()
    expect(wrapper.find('.hd-code').exists()).toBe(false)
    await click('停止共享')
    expect(wrapper.find('.hd-orbit').exists()).toBe(true)
    expect(wrapper.find('.hd-url-actions').exists()).toBe(false)
  })

  it('原生选文件后轮询和切换模式不覆盖草稿，保存失败也可重试', async () => {
    await openDesk()
    await click('添加')
    await click('单文件')
    await click('浏览…')
    expect(payload('pick')).toEqual({ type: 'file' })
    await wrapper.get('dialog form').trigger('submit')
    await vi.advanceTimersByTimeAsync(3100)
    expect(wrapper.text()).toContain('slides.pdf')
    await click('长期服务')
    expect(wrapper.text()).toContain('server.txt')
    expect(wrapper.text()).not.toContain('slides.pdf')
    await click('快速共享')
    saveError = '无法打开共享路径'
    await click('保存更改')
    expect(wrapper.text()).toContain(saveError)
    expect(payload('save').resources[2]).toEqual(readOnlyFile('/home/slides.pdf'))
    expect(wrapper.text()).toContain('slides.pdf')
    expect(requests('start')).toHaveLength(0)
  })

  it('长期服务先设置管理员和 guest，使用选定地址登录而不是生成临时链接', async () => {
    await openDesk()
    await click('长期服务')
    await click('保存并启动')
    const admin = wrapper.get('input[type="password"]')
    await admin.setValue('ExampleCode-678')
    await wrapper.get('input[role="switch"]').setValue(true)
    await wrapper.findAll('input[type="password"]')[1].setValue('gPass1234')
    await wrapper.get('dialog form').trigger('submit')
    await flushPromises()
    expect(payload('save')).toMatchObject({ ...server, password: 'ExampleCode-678', guestPassword: 'gPass1234' })
    expect(wrapper.get('.hd-url-actions a').attributes('href')).toBe(origin)
    expect(requests('link')).toHaveLength(0)
    expect(toDataURL).toHaveBeenCalledWith(origin, expect.anything())
  })

  it('已有密码留空不重置，关闭 guest 不发密码，系统集成由用户逐项开启', async () => {
    state.settings = server
    state.adminConfigured = true
    state.guestEnabled = true
    await openDesk()
    await click('服务设置')
    expect(requests('context-menu')).toHaveLength(0)
    const [guest, autostart, menu] = wrapper.findAll('dialog [role="switch"]')
    await guest.setValue(false)
    await autostart.trigger('click')
    await flushPromises()
    await menu.trigger('click')
    await flushPromises()
    expect(payload('context-menu')).toEqual({ enabled: true })
    expect(payload('autostart')).toEqual({ enabled: true })
    await wrapper.get('dialog form').trigger('submit')
    await flushPromises()
    expect(payload('save')).toEqual({ ...server, disableGuest: true })
  })

  it('手输目录支持编辑、独立权限和移除，未开启下载的目录不放开浏览', async () => {
    state.settings = server
    state.adminConfigured = true
    await openDesk()
    await click('添加')
    await wrapper.get('#hd-path').setValue('/home/other')
    const [download, upload] = wrapper.findAll('dialog input[type="checkbox"]')
    await download.setValue(false)
    await upload.setValue(true)
    await wrapper.get('dialog form').trigger('submit')
    await wrapper.get('[aria-label="编辑other"]').trigger('click')
    await wrapper.get('dialog input[placeholder="other"]').setValue('另一个目录')
    await wrapper.get('dialog form').trigger('submit')
    await wrapper.get('[aria-label="移除server.txt"]').trigger('click')
    await click('移除')
    await click('保存更改')
    expect(payload('save').resources).toEqual([
      { type: 'directory', name: '另一个目录', path: '/home/other', id: '', allowDownload: false, allowUpload: true },
    ])
  })

  it('仅用户确认后才复制文件，保存失败时不把副本列为共享内容', async () => {
    await openDesk()
    const file = new File(['test'], 'A & B.pdf')
    await wrapper.get('main').trigger('drop', { dataTransfer: { files: [file] } })
    expect(wrapper.get('dialog').text()).toContain('4 B')
    const endpoint = 'import?name=A%20%26%20B.pdf'
    expect(requests(endpoint)).toHaveLength(0)
    saveError = '保存失败'
    await click('复制并添加')
    expect(requests(endpoint)[0].request.body).toBe(file)
    expect(new Headers(requests(endpoint)[0].request.headers).get('Content-Type')).toBe('application/octet-stream')
    expect(wrapper.get('.hd-items').text()).not.toContain(file.name)
    saveError = ''
    await click('重试添加')
    expect(requests(endpoint)).toHaveLength(1)
    expect(wrapper.get('.hd-items').text()).toContain(file.name)
    expect(wrapper.text()).toContain('/data/copies/123.pdf')
  })

  it('右键菜单传来的文件必须先手动添加，不能自动保存或启动', async () => {
    system.pendingFile = 'C:\\Work\\example.png'
    await openDesk()
    expect(wrapper.get('.hd-items').text()).not.toContain('example.png')
    await click('添加到快速共享')
    expect(wrapper.get('.hd-items').text()).toContain('example.png')
    expect(requests('save')).toHaveLength(0)
    expect(requests('start')).toHaveLength(0)
  })

  it('仅在打开传输列表时轮询；检查版本和取消传输都需手动触发', async () => {
    state.running = true
    state.active = 1
    await openDesk()
    expect(requests('transfers')).toHaveLength(0)
    const trigger = wrapper.get<HTMLButtonElement>('.hd-activity')
    trigger.element.focus()
    await trigger.trigger('click')
    await flushPromises()
    const progress = wrapper.get('dialog progress')
    expect(progress.attributes('value')).toBe('10')
    expect(progress.attributes('max')).toBe('20')
    expect(progress.attributes('aria-label')).toBe('a.txt 传输进度')
    expect(wrapper.get('.hd-transfer-title').text()).toContain('50%')
    await click('取消传输')
    expect(requests('cancel')).toHaveLength(0)
    await click('确认取消')
    expect(payload('cancel')).toEqual({ id: 't' })
    await wrapper.get('dialog button[aria-label="关闭"]').trigger('click')
    expect(document.activeElement).toBe(trigger.element)
    const count = requests('transfers').length
    await vi.advanceTimersByTimeAsync(6100)
    expect(requests('transfers')).toHaveLength(count)
    expect(requests('update')).toHaveLength(0)
    await click('停止共享')
    expect(wrapper.get('dialog').text()).toContain('等待当前 1 项传输完成')
    expect(requests('stop')).toHaveLength(0)
    await click('取消')
    await click('检查更新')
    expect(requests('update')).toHaveLength(1)
    expect(wrapper.get('dialog a').attributes('href')).toBe('https://example.org/v2')
  })

  it('快速共享不允许目录下载，密码和绝对路径按平台规则验证', () => {
    expect(shareKind({ ...state.settings.resources[0], allowUpload: false, allowDownload: true })).toBeNull()
    expect(validAdminPassword('aaaaaaaaaaaa')).toBe(false)
    expect(validAdminPassword('abcdefghij12')).toBe(true)
    expect(['C:\\Files', '/tmp/files', '\\\\pc\\share'].every(isAbsolutePath)).toBe(true)
    expect(isAbsolutePath('../file.txt')).toBe(false)
  })
})
