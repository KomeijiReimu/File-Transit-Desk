import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toDataURL } from 'qrcode'
import HostView from '@/views/HostView.vue'
import type { HostState, Resource, SaveRequest, Settings, SystemInfo } from './control'
import ResourceEditor from './ResourceEditor.vue'
import { isAbsolutePath, readOnlyFile, shareKind, validAdminPassword } from './sharing'

vi.mock('qrcode', () => ({ toDataURL: vi.fn(async () => 'data:image/png;base64,qr') }))

const origin = 'http://192.168.1.9:17878'
let wrapper: VueWrapper
let state: HostState
let server: Settings
let system: SystemInfo
let calls: { endpoint: string; request: RequestInit }[]
let saveError = ''
let afterSave: (() => void) | undefined
let afterStart: (() => void) | undefined
let afterLink: (() => void) | undefined
let delayed: Partial<Record<string, Promise<Response>>>
const requests = (name: string) => calls.filter(call => call.endpoint === name)
const payload = (name: string) => JSON.parse(requests(name)[0].request.body as string)

function holdRequest(endpoint: 'quit' | 'cancel') {
  let resolve!: (response: Response) => void
  delayed[endpoint] = new Promise<Response>(done => { resolve = done })
  return resolve
}

function fixture(endpoint: string, request: RequestInit) {
  calls.push({ endpoint, request })
  if (delayed[endpoint]) return delayed[endpoint]
  switch (endpoint) {
    case 'exchange': return Response.json({ session: 'session-for-tab' })
    case 'state': return Response.json(state)
    case 'system': return Response.json(system)
    case 'profile?mode=server': return Response.json(server)
    case 'profile?mode=quick': return Response.json(state.settings)
    case 'start': state.running = true; afterStart?.(); break
    case 'stop': state.running = false; break
    case 'save': {
      if (saveError) return Response.json({ error: saveError }, { status: 409 })
      const { mode, host, port, username, resources } = JSON.parse(request.body as string) as SaveRequest
      // Match Go SetResources + Resources: allocate IDs first, read directories before files.
      const assigned = resources.map((r, i) => ({ ...r, id: r.id || `new${i}` }))
      const ordered = [...assigned.filter(r => r.type === 'directory'), ...assigned.filter(r => r.type === 'file')]
      state.settings = { mode, host, port, username, resources: ordered }
      afterSave?.()
      break
    }
    case 'pick': return Response.json({ path: '/home/slides.pdf' })
    case 'link': afterLink?.(); return Response.json({ path: '/share/share-token' })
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
  wrapper = mount(HostView, { attachTo: document.body })
  return flushPromises()
}

async function click(text: string) {
  const button = wrapper.findAll('button').find(button => button.text() === text)
  if (!button) throw new Error(`找不到按钮：${text}`)
  await button.trigger('click')
  await flushPromises()
}

async function addDirectory(path: string) {
  await click('添加')
  await wrapper.get('#hd-path').setValue(path)
  await wrapper.get('dialog form').trigger('submit')
}

async function confirmQuit() {
  await click('退出程序')
  await wrapper.get('dialog .hd-stop').trigger('click')
  await flushPromises()
}

function selectedPath() {
  return wrapper.find('.hd-resource[aria-pressed="true"]').attributes('title')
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

  it('确认退出后即使缓存传输数为零也撤下二维码，保留会话和可重新打开的传输列表', async () => {
    const finishQuit = holdRequest('quit')
    const finishCancel = holdRequest('cancel')
    await openDesk()
    await click('开始共享')
    expect(wrapper.find('.hd-code').exists()).toBe(true)
    expect(wrapper.get('.hd-activity strong').text()).toBe('0')
    await confirmQuit()
    expect(requests('quit')).toHaveLength(1)
    expect(wrapper.find('.hd-code').exists()).toBe(false)
    expect(wrapper.find('.hd-access-tools').exists()).toBe(false)
    expect(wrapper.find('.hd-make-link').exists()).toBe(false)
    expect(wrapper.get('dialog').text()).toContain('传输结束后将退出')
    expect(wrapper.get('dialog').text()).toContain('a.txt')
    expect(wrapper.text()).not.toContain('程序已退出')
    expect(sessionStorage.length).toBe(1)
    await wrapper.get('dialog').trigger('cancel')
    await flushPromises()
    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(document.activeElement).toBe(wrapper.get('.hd-activity').element)
    expect(wrapper.get('.hd-caption').text()).toContain('传输结束后将退出')
    expect(wrapper.get('.hd-power').attributes('disabled')).toBeDefined()
    await click('查看传输')
    await click('取消传输')
    expect(requests('cancel')).toHaveLength(0)
    await click('确认取消')
    expect(payload('cancel')).toEqual({ id: 't' })
    expect(new Headers(requests('cancel')[0].request.headers).get('Authorization')).toBe('Bearer session-for-tab')
    await wrapper.get('dialog button[aria-label="关闭"]').trigger('click')
    expect(wrapper.find('dialog').exists()).toBe(false)
    finishCancel(Response.json({ ok: true }))
    await flushPromises()
    await vi.advanceTimersByTimeAsync(6100)
    expect(requests('transfers')).toHaveLength(2)
    expect(sessionStorage.length).toBe(1)
    expect(wrapper.text()).not.toContain('程序已退出')
    await click('查看传输')
    finishQuit(Response.json({ ok: true }))
    await flushPromises()
    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(wrapper.text()).toContain('程序已退出')
    expect(sessionStorage.length).toBe(0)
  })

  it('长期服务退出等待期间隐藏管理入口，退出失败后刷新状态并恢复操作', async () => {
    const finishQuit = holdRequest('quit')
    state.settings = server
    state.running = true
    state.active = 1
    await openDesk()
    expect(wrapper.get('.hd-url-actions a').attributes('href')).toBe(origin)
    await confirmQuit()
    expect(wrapper.find('.hd-access-tools').exists()).toBe(false)
    expect(wrapper.find('.hd-code').exists()).toBe(false)
    await vi.advanceTimersByTimeAsync(2100)
    expect(requests('transfers')).toHaveLength(2)
    state.active = 2
    finishQuit(Response.json({ error: '退出失败，请重试。' }, { status: 500 }))
    await flushPromises()
    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(wrapper.get('[role="alert"]').text()).toContain('退出失败，请重试。')
    expect(wrapper.text()).not.toContain('程序已退出')
    expect(wrapper.get('.hd-url-actions a').attributes('href')).toBe(origin)
    expect(wrapper.get('.hd-activity strong').text()).toBe('2')
    expect(wrapper.get('.hd-power').attributes('disabled')).toBeUndefined()
    expect(sessionStorage.length).toBe(1)
    delete delayed.quit
    await confirmQuit()
    expect(wrapper.text()).toContain('程序已退出')
  })

  it('退出失败后不恢复旧的快速共享链接，允许重新生成', async () => {
    const finishQuit = holdRequest('quit')
    await openDesk()
    await click('开始共享')
    await confirmQuit()
    await wrapper.get('dialog').trigger('cancel')
    finishQuit(Response.json({ error: '程序仍在运行。' }, { status: 409 }))
    await flushPromises()
    expect(wrapper.find('.hd-code').exists()).toBe(false)
    expect(requests('link')).toHaveLength(1)
    await click('生成收件链接')
    expect(requests('link')).toHaveLength(2)
    expect(wrapper.find('.hd-code').exists()).toBe(true)
  })

  it('启动后只为当前项生成一次链接；切换和停服立即撤下二维码', async () => {
    state.settings.host = '127.0.0.1'
    await openDesk()
    expect(toDataURL).not.toHaveBeenCalled()
    await wrapper.get('select[aria-label="选择局域网 IP"]').setValue('192.168.1.9')
    await click('保存并启动')
    expect(payload('save').host).toBe('192.168.1.9')
    expect(payload('link')).toEqual({ id: 'inbox', kind: 'upload', expected: state.settings.resources[0] })
    expect(toDataURL).toHaveBeenCalledWith(`${origin}/share/share-token`, expect.objectContaining({ margin: 4 }))
    expect(wrapper.get('button[aria-label="服务设置"]').attributes('disabled')).toBeDefined()
    await vi.advanceTimersByTimeAsync(6100)
    expect(requests('link')).toHaveLength(1)
    await wrapper.findAll('.hd-resource')[1].trigger('click')
    expect(wrapper.find('.hd-code').exists()).toBe(false)
    await click('生成下载链接')
    expect(JSON.parse(requests('link')[1].request.body as string)).toEqual({ id: 'notes', kind: 'download', expected: state.settings.resources[1] })
    await click('停止共享')
    expect(wrapper.find('.hd-code').exists()).toBe(false)
  })

  it('新建收件目录后立即启动，按服务端分配的 ID 发收件链接，绝不误发重排后的私人文件', async () => {
    await openDesk()
    await addDirectory('/home/drop')
    expect(selectedPath()).toBe('/home/drop')
    await click('保存并启动')
    const directory = { ...state.settings.resources[0], name: 'drop', path: '/home/drop', id: 'new2' }
    expect(state.settings.resources.map(r => r.id)).toEqual(['inbox', 'new2', 'notes'])
    expect(selectedPath()).toBe('/home/drop')
    expect(requests('link')).toHaveLength(1)
    expect(payload('link')).toEqual({ id: 'new2', kind: 'upload', expected: directory })
    expect(wrapper.get('.hd-code img').attributes('alt')).toBe('临时收件二维码')
  })

  it('单独保存后，轮询、移除前一行与再次启动都跟随选择，不跟随行号', async () => {
    await openDesk()
    await addDirectory('/home/drop')
    await click('保存更改')
    state.settings.resources.reverse()
    await vi.advanceTimersByTimeAsync(3100)
    expect(selectedPath()).toBe('/home/drop')
    await wrapper.get('[aria-label="移除notes.txt"]').trigger('click')
    state.settings.resources.reverse()
    await vi.advanceTimersByTimeAsync(3100)
    await click('移除')
    expect(selectedPath()).toBe('/home/drop')
    expect(wrapper.get('.hd-items').text()).not.toContain('notes.txt')
    afterStart = () => state.settings.resources.reverse()
    await click('保存并启动')
    expect(payload('link')).toEqual({ id: 'new2', kind: 'upload', expected: state.settings.resources[0] })
    state.settings.resources.reverse()
    await vi.advanceTimersByTimeAsync(3100)
    expect(selectedPath()).toBe('/home/drop')
    expect(wrapper.find('.hd-code').exists()).toBe(true)
    expect(requests('link')).toHaveLength(1)
  })

  it('编辑时列表重排仍修改原目标，选择跟随明确提交的新类型与权限', async () => {
    await openDesk()
    await wrapper.get('[aria-label="编辑收件箱"]').trigger('click')
    state.settings.resources.reverse()
    await vi.advanceTimersByTimeAsync(3100)
    const replacement = { ...readOnlyFile('/home/new.txt'), id: 'inbox' }
    wrapper.getComponent(ResourceEditor).vm.$emit('apply', replacement)
    await flushPromises()
    expect(selectedPath()).toBe('/home/new.txt')
    await click('保存并启动')
    expect(state.settings.resources.map(r => r.id)).toEqual(['notes', 'inbox'])
    expect(payload('link')).toEqual({ id: 'inbox', kind: 'download', expected: replacement })
  })

  it('删除所选项后不默认改选其他文件，直到用户重新选择', async () => {
    await openDesk()
    await wrapper.get('[aria-label="移除收件箱"]').trigger('click')
    await click('移除')
    await click('保存并启动')
    await vi.advanceTimersByTimeAsync(3100)
    expect(wrapper.find('.hd-item.is-selected').exists()).toBe(false)
    expect(requests('link')).toHaveLength(0)
    await wrapper.get('.hd-resource').trigger('click')
    await click('开始共享')
    expect(payload('link').id).toBe('notes')
  })

  it('多个相同草稿无法唯一匹配服务端分配的 ID 时不签发', async () => {
    await openDesk()
    await addDirectory('/home/duplicate')
    await addDirectory('/home/duplicate')
    await click('保存并启动')
    expect(requests('link')).toHaveLength(0)
    expect(wrapper.find('.hd-item.is-selected').exists()).toBe(false)
  })

  it('服务端未返回新增目标时，不能认领原来同路径、同名的资源', async () => {
    state.settings.resources[0].name = 'inbox'
    await openDesk()
    await addDirectory('/home/inbox')
    afterSave = () => { state.settings.resources = state.settings.resources.filter(r => r.id !== 'new2') }
    await click('保存并启动')
    expect(requests('link')).toHaveLength(0)
    expect(wrapper.find('.hd-item.is-selected').exists()).toBe(false)
  })

  it.each([
    ['删除目标', (rows: Resource[]) => rows.shift()],
    ['相同内容换了 ID', (rows: Resource[]) => { rows[0].id = 'replacement' }],
    ['同 ID 更换路径', (rows: Resource[]) => { rows[0].path = '/home/private' }],
    ['同 ID 更换名称', (rows: Resource[]) => { rows[0].name = '新收件箱' }],
    ['同 ID 更换权限', (rows: Resource[]) => { rows[0].allowDownload = true }],
    ['同 ID 改为文件', (rows: Resource[]) => { rows[0] = { ...rows[1], id: 'inbox' } }],
  ] as const)('启动过程中其他窗口%s，不再自动签发', async (_, mutate) => {
    await openDesk()
    afterStart = () => { mutate(state.settings.resources) }
    await click('开始共享')
    expect(requests('link')).toHaveLength(0)
    expect(toDataURL).not.toHaveBeenCalled()
    expect(wrapper.find('.hd-item.is-selected').exists()).toBe(false)
  })

  it('手动生成前后重新核对目标，期间同 ID 内容变化不显示返回的二维码', async () => {
    state.running = true
    await openDesk()
    state.settings.resources[0].path = '/home/replaced'
    await click('生成收件链接')
    expect(requests('link')).toHaveLength(0)
    await wrapper.findAll('.hd-resource')[1].trigger('click')
    const expected = { ...state.settings.resources[1] }
    afterLink = () => { state.settings.resources[1].path = '/home/private.pdf' }
    await click('生成下载链接')
    expect(payload('link')).toEqual({ id: 'notes', kind: 'download', expected })
    expect(toDataURL).not.toHaveBeenCalled()
    expect(wrapper.find('.hd-url-actions').exists()).toBe(false)
  })

  it('轮询发现同 ID 内容变化时丢弃旧链接，即使内容恢复也不再显示', async () => {
    await openDesk()
    await click('开始共享')
    expect(wrapper.find('.hd-code').exists()).toBe(true)
    state.settings.resources[0].path = '/home/replaced'
    await vi.advanceTimersByTimeAsync(3100)
    expect(wrapper.find('.hd-code').exists()).toBe(false)
    expect(wrapper.find('.hd-url-actions').exists()).toBe(false)
    state.settings.resources[0].path = '/home/inbox'
    await vi.advanceTimersByTimeAsync(3100)
    expect(wrapper.find('.hd-code').exists()).toBe(false)
    expect(requests('link')).toHaveLength(1)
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

  describe('路径原样校验', () => {
    async function expectBlocked() {
      const editor = wrapper.getComponent(ResourceEditor)
      await wrapper.get('dialog form').trigger('submit')
      expect(editor.emitted('apply')).toBeUndefined()
      expect(wrapper.get('dialog [role="alert"]').text()).not.toBe('')
      expect(wrapper.get('#hd-path').attributes('aria-invalid')).toBe('true')
      expect(requests('save')).toHaveLength(0)
      expect(requests('start')).toHaveLength(0)
      expect(requests('link')).toHaveLength(0)
    }

    it('原生选择异常、空结果和非法文件名不能沿用之前的文件，重新选择后只分享新文件', async () => {
      await openDesk()
      await wrapper.get('[aria-label="编辑notes.txt"]').trigger('click')
      const field = wrapper.get<HTMLTextAreaElement>('#hd-path')
      for (const response of [
        Response.json({ error: '文件路径不受支持。' }, { status: 400 }),
        Response.json({ path: '' }),
        Response.json({ path: '/home/notes.txt ' }),
        Response.json({ path: '/home/no\r\ntes.txt' }),
        Response.json({ path: '/home/no\0tes.txt' }),
        Response.json({ path: '/home/\ud800.txt' }),
      ]) {
        await field.setValue('/home/notes.txt')
        delayed.pick = Promise.resolve(response)
        await click('浏览…')
        expect(field.element.value).toBe('')
        await wrapper.get('dialog input[placeholder="默认使用文件名"]').setValue('文件')
        await expectBlocked()
      }
      const valid = '/home/简报 🗂️ 01.txt'
      delayed.pick = Promise.resolve(Response.json({ path: valid }))
      await click('浏览…')
      expect(field.element.value).toBe(valid)
      await wrapper.get('dialog form').trigger('submit')
      await wrapper.get('[title="/home/简报 🗂️ 01.txt"]').trigger('click')
      await click('保存并启动')
      expect(payload('save').resources[1].path).toBe(valid)
      expect(payload('link')).toMatchObject({ id: 'notes', kind: 'download', expected: { path: valid } })
    })

    it('手输目录拒绝首尾空白、控制符和无效字符，纠正后原样保留内部空格、Unicode 和尾斜杠', async () => {
      await openDesk()
      await click('添加')
      const field = wrapper.get('#hd-path')
      for (const invalid of [
        '/home/inbox ', ' /home/inbox', '/home/inbox\u3000', '/home/in\rbox', '/home/in\nbox',
        '/home/in\0box', '/home/in\tbox', '/home/in\ufffdbox', '/home/in\ud800box', '/home/in\udcffbox',
      ]) {
        await field.setValue(invalid)
        await expectBlocked()
      }
      const valid = '/home/收件 📥 订单/'
      await field.setValue(valid)
      await wrapper.get('dialog form').trigger('submit')
      expect(selectedPath()).toBe(valid)
      await click('保存并启动')
      expect(payload('save').resources[2].path).toBe(valid)
      expect(payload('link')).toMatchObject({ kind: 'upload', expected: { path: valid } })
    })

    it('粘贴多行路径时阻止浏览器拼接或回退到旧目录，随后可原样选择 Windows 目录', async () => {
      await openDesk()
      await click('添加')
      const field = wrapper.get<HTMLTextAreaElement>('#hd-path')
      for (const separator of ['\r', '\n', '\r\n']) {
        await field.setValue('/home/inbox')
        field.element.select()
        const paste = new Event('paste', { bubbles: true, cancelable: true })
        Object.defineProperty(paste, 'clipboardData', { value: { getData: () => `/home/in${separator}box` } })
        field.element.dispatchEvent(paste)
        expect(paste.defaultPrevented).toBe(true)
        await expectBlocked()
        expect(field.element.value).toBe('')
      }
      const valid = 'C:\\项目 文件\\收件箱\\'
      delayed.pick = Promise.resolve(Response.json({ path: valid }))
      await click('浏览…')
      expect(field.element.value).toBe(valid)
      await wrapper.get('dialog form').trigger('submit')
      await click('保存更改')
      expect(payload('save').resources[2]).toMatchObject({ path: valid, name: '收件箱' })
      expect(requests('link')).toHaveLength(0)
    })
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
    afterSave = () => state.settings.resources.reverse()
    await click('重试添加')
    expect(requests(endpoint)).toHaveLength(1)
    expect(wrapper.get('.hd-items').text()).toContain(file.name)
    expect(wrapper.text()).toContain('/data/copies/123.pdf')
    expect(selectedPath()).toBe('/data/copies/123.pdf')
    await click('开始共享')
    expect(payload('link')).toEqual({ id: 'new2', kind: 'download', expected: state.settings.resources[0] })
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
