import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { control, SessionError, type HostState, type SaveRequest, type Settings } from './control'
import { isAbsolutePath, readOnlyFile, shareKind, validPassword } from './sharing'
import { useHost } from './useHost'

let wrapper: VueWrapper | undefined
let host: ReturnType<typeof useHost>
let live: HostState
let accounts: Settings
let root: string
let pendingFiles: string[]
let calls: { endpoint: string; init: RequestInit }[]
let failSave: boolean
let onLink: (() => void) | undefined
const requests = (endpoint: string) => calls.filter(call => call.endpoint === endpoint)
const body = (endpoint: string, index = 0) => JSON.parse(requests(endpoint)[index].init.body as string)

async function connect() {
  wrapper = mount({ setup() { host = useHost('launch'); return () => null } })
  await flushPromises()
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  root = '/desk'
  failSave = false
  pendingFiles = []
  onLink = undefined
  calls = []
  const settings: Settings = {
    host: '192.168.1.9', port: 17878, mode: 'quick', access: 'open', username: '',
    autoHost: true, uploadMaxMB: 5, uploadMaxFileMB: 3,
    resources: [{ ...readOnlyFile('/one'), id: 'a' }, { ...readOnlyFile('/two'), id: 'b' }],
  }
  live = {
    settings, managementId: 'first', active: 0, running: true, stopping: false, inbox: '/inbox',
    addresses: [], interfaces: [], adminConfigured: true, guestEnabled: true,
  }
  accounts = {
    ...settings, mode: 'server', access: 'accounts', username: 'admin',
    resources: [{ ...readOnlyFile('/private'), id: 'a' }],
  }
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const endpoint = url.slice('/control/api/'.length)
    calls.push({ endpoint, init })
    switch (endpoint) {
      case 'exchange': return Response.json({ session: 'tab-session' })
      case 'storage':
        if (init.method === 'GET') return Response.json({ root, system: '/system', portable: '/app', fixed: false, existing: false })
        root = JSON.parse(init.body as string).path
        break
      case 'system': return Response.json({ pendingFile: pendingFiles.shift() })
      case 'state': return Response.json(live)
      case 'profile?mode=server': return Response.json(accounts)
      case 'profile?mode=quick': return Response.json(settings)
      case 'save': {
        if (failSave) return Response.json({ error: '文件正在传输。' }, { status: 409 })
        const { password, accessPassword, guestPassword, disableGuest, ...input } = JSON.parse(init.body as string) as SaveRequest
        const resources = input.resources.map((r, i) => ({ ...r, id: r.id || `new${i}` })).reverse()
        live.settings = { ...input, resources }
        live.managementId += '-saved'
        break
      }
      case 'start': live.running = true; break
      case 'stop': live.stopping = live.active > 0; live.running = false; break
      case 'stop-now': live.running = false; break
      case 'link': onLink?.(); return Response.json({ path: '/share/key' })
    }
    return Response.json({ ok: true })
  }))
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  sessionStorage.clear()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('控制请求', () => {
  it('访问和账号密码按 UTF-8 字节数校验，路径不裁剪，目录不发下载链接', () => {
    expect(validPassword('')).toBe(false)
    expect(validPassword('1')).toBe(true)
    expect(validPassword('🟠'.repeat(256))).toBe(true)
    expect(validPassword('🟠'.repeat(256) + '1')).toBe(false)
    expect(isAbsolutePath('C:\\共享 文件\\')).toBe(true)
    expect(isAbsolutePath('/a ')).toBe(false)
    expect(isAbsolutePath('/a\nb')).toBe(false)
    expect(shareKind({ ...readOnlyFile('/a'), type: 'directory' })).toBeNull()
  })

  it('所有管理请求绑定同一代服务，管理 ID 以查询参数传递，业务 ID 为数字', async () => {
    await connect()
    const id = 'first/+=&'
    await control.accounts(id, 2)
    await control.account(id, { action: 'enable', id: 4 })
    await control.messages(id)
    await control.message(id, '你好')
    await control.activity(id)
    await control.links(id)
    await control.revoke(id, 7)
    const endpoints = calls.slice(-7).map(c => c.endpoint)
    expect(endpoints).toEqual(['accounts', 'account', 'messages', 'message', 'activity', 'links', 'revoke']
      .map(name => `${name}?managementId=first%2F%2B%3D%26${name === 'accounts' ? '&page=2' : ''}`))
    expect(body(endpoints[1])).toEqual({ action: 'enable', id: 4 })
    expect(body(endpoints[3])).toEqual({ body: '你好' })
    expect(body(endpoints[6])).toEqual({ id: 7 })
    await expect(control.links('')).rejects.toThrow()
    await control.reveal()
    await control.reveal('a')
    expect(body('reveal')).toEqual({})
    expect(body('reveal', 1)).toEqual({ id: 'a' })
  })

  it('错误不回显访问密码，会话过期时清空状态和设置草稿', async () => {
    await connect()
    host.open('settings')
    await host.switchAccess('password')
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: 'bad 123' }, { status: 409 }))
    await host.save(false, { ...host.settings.value!, accessPassword: '123' })
    expect(host.error.value).not.toContain('123')
    expect(host.panel.value).toBe('settings')
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 401 }))
    await host.refresh()
    expect(host.expired.value).toBe(true)
    expect(host.settings.value).toBeUndefined()
    expect(host.panel.value).toBeUndefined()
    await expect(control.inbox()).rejects.toBeInstanceOf(SessionError)
  })
})

describe('本机控制状态', () => {
  it('首次只读数据位置，选择后重读，启动不保存设置也不自动签发', async () => {
    root = ''
    live.running = false
    live.settings.resources = []
    await connect()
    expect(calls.map(c => c.endpoint)).toEqual(['exchange', 'storage'])
    await host.setStorage('/app ')
    expect(requests('storage')).toHaveLength(1)
    await host.setStorage('/应用 数据/', true)
    expect(body('storage', 1)).toEqual({ path: '/应用 数据/', migrate: true })
    expect(host.storage.value?.root).toBe('/应用 数据/')
    await Promise.all([host.start(), host.start()])
    expect(host.state.value?.running).toBe(true)
    expect(requests('start')).toHaveLength(1)
    expect(requests('save')).toHaveLength(0)
    expect(requests('link')).toHaveLength(0)
  })

  it('切换账号先读该域，轮询不抢表单，显式保存只提交该域资源和密码', async () => {
    await connect()
    host.open('settings')
    await host.switchAccess('accounts')
    await host.refresh()
    expect(host.settings.value).toEqual(accounts)
    expect(requests('save')).toHaveLength(0)
    await host.save(false, {
      ...accounts, password: '1', guestPassword: '2', accessPassword: 'not-for-accounts', resources: live.settings.resources,
    })
    expect(body('save')).toEqual({ ...accounts, password: '1', guestPassword: '2' })
    expect(requests('stop')).toHaveLength(0)
    host.open('settings')
    await host.switchAccess('password')
    expect(host.settings.value?.resources[0].path).toBe('/one')
    await host.save(false, { ...host.settings.value!, accessPassword: '3', guestPassword: '4', password: '5' })
    expect(body('save', 1)).toMatchObject({ access: 'password', accessPassword: '3' })
    expect(body('save', 1)).not.toHaveProperty('password')
    expect(body('save', 1)).not.toHaveProperty('guestPassword')
  })

  it('运行时编辑按资源身份追踪；失败不关闭，成功后恢复选择，其他设置草稿不随资源提交', async () => {
    await connect()
    host.open('edit', 0)
    const replacement = { ...live.settings.resources[0], name: '更新' }
    live.settings.resources.reverse()
    await host.refresh()
    expect(host.editing.value).toBe(1)
    failSave = true
    await host.saveResource(replacement)
    expect(host.panel.value).toBe('edit')
    expect(host.item.value?.name).toBe('one')
    failSave = false
    await host.saveResource(replacement)
    expect(host.panel.value).toBeUndefined()
    expect(host.item.value).toEqual(replacement)
    host.setHost('127.0.0.1')
    await host.saveResource(readOnlyFile('/three'))
    expect(requests('save')).toHaveLength(2)
  })

  it('设置表单保留原值，保存时不会重新共享已被移除的内容', async () => {
    await connect()
    host.open('settings')
    const form = host.settings.value!
    live.settings.resources.shift()
    live.settings.port = 8080
    await host.refresh()
    expect(host.settings.value).toBe(form)
    await host.save(false, { ...form, port: 9000 })
    expect(body('save')).toMatchObject({ resources: [{ id: 'b' }], port: 9000 })
  })

  it('设置面板拒绝轮询后的新版本，重开后使用快照版本而不是表单版本', async () => {
    live.settings.revision = 'quick-1'
    await connect()
    host.open('settings')
    const form = host.settings.value!
    live.settings.revision = 'quick-2'
    live.settings.port = 9001
    await host.refresh()
    await host.save(false, { ...form, port: 9000, revision: 'quick-2' })
    expect(requests('save')).toHaveLength(0)
    expect(host.error.value).toContain('重新打开')
    expect(host.settings.value?.revision).toBe('quick-1')
    host.discard()
    host.open('settings')
    await host.save(false, { ...host.settings.value!, port: 9002, revision: undefined })
    expect(body('save')).toMatchObject({ revision: 'quick-2', port: 9002 })
  })

  it('跨域保存仅使用目标 profile 的版本和资源，不能混入旧域字段', async () => {
    live.settings.revision = 'quick-1'
    accounts.revision = 'accounts-1'
    const form = { ...accounts }
    accounts = {
      ...accounts, registrationEnabled: true, registrationApprovalRequired: false,
      remoteAdmin: false, totpEnabled: true, totpConfigured: true,
    }
    await connect()
    host.open('settings')
    await host.switchAccess('accounts')
    await host.refresh()
    await host.save(false, { ...form, revision: 'quick-1', resources: live.settings.resources })
    expect(body('save')).toEqual(accounts)
    host.open('settings')
    await host.switchAccess('open')
    await host.save(false, { ...host.settings.value!, revision: undefined })
    expect(body('save', 1)).toMatchObject({ revision: 'quick-1', resources: [{ path: '/one' }, { path: '/two' }] })
    expect(body('save', 1)).not.toHaveProperty('remoteAdmin')
  })

  it.each(['add', 'edit', 'toggle', 'remove'] as const)('%s 面板打开后版本改变，保留原编辑内容但拒绝覆盖', async panel => {
    live.settings.revision = 'before'
    await connect()
    host.open(panel, 0)
    const old = host.settings.value!.resources[0]
    live.settings.resources[0].path = '/replacement'
    live.settings.revision = 'after'
    live.managementId = 'replacement'
    await host.refresh()
    const edited = panel === 'toggle' ? { ...old, disabled: true } : old
    await host.saveResource(panel === 'remove' ? undefined : panel === 'add' ? readOnlyFile('/new') : edited)
    expect(host.panel.value).toBe(panel)
    expect(host.error.value).toContain('重新打开')
    expect(host.settings.value!.resources[0].path).toBe('/one')
    expect(host.state.value!.settings.resources[0].path).toBe('/replacement')
    expect(requests('save')).toHaveLength(0)
  })

  describe('拖放文件夹', () => {
    const folder = { webkitGetAsEntry: () => ({ isDirectory: true, name: '图片', fullPath: '/图片' }) }
    const fileItem = { webkitGetAsEntry: () => ({ isDirectory: false }) }
    const file = new File(['a'], 'A')

    it.each([false, true])('仅预选文件夹，等用户选择真实路径和权限后再保存（占位文件：%s）', async placeholder => {
      await connect()
      const before = calls.length
      host.offerImport(placeholder ? [new File([], '图片')] : [], [folder])
      expect(host.panel.value).toBe('add-folder')
      expect(host.editing.value).toBe(-1)
      expect(host.importFiles.value).toEqual([])
      await host.importCopy()
      expect(calls).toHaveLength(before)
      const selected = { id: '', name: '相册', type: 'directory' as const, path: '/home/相册', allowDownload: false, allowUpload: true }
      await host.saveResource(selected)
      expect(body('save').resources.at(-1)).toEqual(selected)
      expect(host.panel.value).toBeUndefined()
      expect(calls.some(c => c.endpoint.startsWith('import?'))).toBe(false)
    })

    it('混合、多个文件夹或不完整的文件列表不导入任何一项，可重新选择多个文件', async () => {
      await connect()
      const before = calls.length
      host.offerImport([], [folder, folder])
      expect(host.error.value).toContain('单独拖入一个文件夹')
      host.offerImport([file], [fileItem, folder])
      expect(host.error.value).toContain('只选择文件')
      host.offerImport([file], [fileItem, fileItem])
      expect(host.error.value).toContain('重新选择')
      host.offerImport([file], [{ webkitGetAsEntry: () => { throw new Error() } }])
      expect(host.error.value).toContain('重新选择')
      expect(host.panel.value).toBeUndefined()
      expect(host.importFiles.value).toEqual([])
      const files = [file, new File([], 'B')]
      host.offerImport(files, [fileItem, fileItem])
      expect(host.panel.value).toBe('import')
      expect(host.importFiles.value).toEqual(files)
      expect(host.error.value).toBe('')
      expect(calls).toHaveLength(before)
    })

    it('不抢占旧表单、保存或停服流程，目录添加也拒绝覆盖新的配置版本', async () => {
      live.settings.revision = 'v1'
      await connect()
      host.open('edit', 1)
      host.offerImport([], [folder])
      expect(host.panel.value).toBe('edit')
      expect(host.editing.value).toBe(1)
      host.open()
      const saving = host.saveResource(readOnlyFile('/other'))
      host.offerImport([], [folder])
      expect(host.panel.value).toBeUndefined()
      await saving
      live.stopping = true
      await host.refresh()
      host.offerImport([], [folder])
      expect(host.panel.value).toBeUndefined()
      live.stopping = false
      live.running = false
      await host.refresh()
      host.offerImport([], [folder])
      expect(host.panel.value).toBe('add-folder')
      live.settings.revision = 'v2'
      await host.refresh()
      await host.saveResource({ id: '', type: 'directory', name: '相册', path: '/home/相册', allowUpload: true, allowDownload: false })
      expect(host.error.value).toContain('重新打开')
      expect(requests('save')).toHaveLength(1)
      host.open()
      host.open('add')
      expect(host.panel.value).toBe('add')
    })
  })

  it('确认导入前版本改变，不复制文件也不保存', async () => {
    live.settings.revision = 'before'
    await connect()
    const file = new File(['a'], 'A')
    host.offerImport([file])
    live.settings.revision = 'after'
    await host.refresh()
    await host.importCopy()
    expect(host.importFiles.value).toEqual([file])
    expect(requests('import?name=A')).toHaveLength(0)
    expect(requests('save')).toHaveLength(0)
    expect(host.error.value).toContain('重新打开')
  })

  it('账号导入先校验受众再复制，复制期间修改选择或重复提交不能改变首批授权', async () => {
    live.settings = accounts
    await connect()
    host.offerImport([new File(['a'], 'A'), new File(['b'], 'B')])
    await host.importCopy()
    await host.importCopy({ mode: 'selected', members: [] })
    expect(calls.some(call => call.endpoint.startsWith('import?'))).toBe(false)
    expect(requests('save')).toHaveLength(0)
    const copy = vi.spyOn(control, 'importFile')
      .mockResolvedValueOnce({ path: '/copies/A' })
      .mockResolvedValueOnce({ path: '/copies/B' })
    const scope = { mode: 'selected' as const, members: ['alice'] }
    const pending = host.importCopy(scope)
    scope.members[0] = 'bob'
    await host.importCopy({ mode: 'all' })
    const added = await pending
    expect(copy).toHaveBeenCalledTimes(2)
    expect(requests('save')).toHaveLength(1)
    expect(body('save').resources.slice(1)).toEqual(['A', 'B'].map(name => ({
      ...readOnlyFile(`/copies/${name}`), accountAccess: { mode: 'selected', members: ['alice'] },
    })))
    expect(added?.map(resource => resource.name)).toEqual(['A', 'B'])
  })

  it('已暂停项和已选收件人的副本不能跨服务代次提交，不能误改其他访问方式', async () => {
    accounts.resources[0].disabled = true
    live.settings = accounts
    await connect()
    const selected = { mode: 'selected' as const, members: ['alice'] }
    host.open('audience', 0)
    live.managementId = 'second'
    await host.refresh()
    await host.saveAudience(selected)
    expect(host.error.value).toContain('重新打开')
    host.open()
    host.offerImport([new File(['a'], 'A')])
    live.managementId = 'third'
    await host.refresh()
    await host.importCopy(selected)
    expect(host.error.value).toContain('重新打开')
    host.open()
    live.settings = { ...accounts, mode: 'quick', access: 'open' }
    await host.refresh()
    host.open('audience', 0)
    expect(host.panel.value).toBeUndefined()
    await host.saveAudience(selected)
    expect(requests('save')).toHaveLength(0)
    expect(requests('import?name=A')).toHaveLength(0)
  })

  it('导入保存失败后重读已停服务，保留副本和表单，不能用新版本重复提交', async () => {
    live.settings.revision = 'before'
    await connect()
    host.offerImport([new File(['a'], 'A')])
    vi.spyOn(control, 'importFile').mockImplementationOnce(async () => {
      live.running = false
      live.managementId = 'stopped'
      live.settings.revision = 'after'
      return { path: '/copies/A' }
    })
    failSave = true
    await host.importCopy()
    expect(body('save').revision).toBe('before')
    expect(host.state.value?.running).toBe(false)
    expect(host.panel.value).toBe('import')
    expect(host.importedPath.value).toBe('/copies/A')
    expect(host.error.value).toContain('重新打开')
    await host.importCopy()
    expect(requests('save')).toHaveLength(1)
  })

  it('保存失败只改变运行状态时保留编辑目标，可重试原版本', async () => {
    live.settings.revision = 'v1'
    await connect()
    host.open('edit', 0)
    const edited = { ...host.item.value!, name: '改名' }
    live.running = false
    live.managementId = 'stopped'
    failSave = true
    await host.saveResource(edited)
    expect(host.state.value?.running).toBe(false)
    expect(host.panel.value).toBe('edit')
    expect(host.editing.value).toBe(0)
    expect(host.error.value).toContain('正在传输')
    failSave = false
    await host.saveResource(edited)
    expect(body('save', 1)).toMatchObject({ revision: 'v1', resources: [edited, { id: 'b' }] })
  })

  it('指定账号和管理员共享的文件不能签发公开链接', async () => {
    const file = { ...readOnlyFile('/one'), accountAccess: { mode: 'selected' as const, members: ['lin'] } }
    await expect(control.link(file, 'download', live.managementId)).rejects.toThrow('访问范围限于指定账号和管理员，不能创建公开链接。')
    expect(requests('link')).toHaveLength(0)
  })

  it('单独暂停和恢复共享会保留原有权限，不会连带提交未保存的设置', async () => {
    const directory = { ...live.settings.resources[0], type: 'directory' as const, allowUpload: true }
    live.settings.resources[0] = directory
    await connect()
    await host.generateLink()
    host.open('edit', 0)
    await host.saveResource({ ...directory, disabled: true })
    expect(host.item.value).toEqual({ ...directory, disabled: true })
    expect(host.sharePath.value).toBe('')
    expect(shareKind(host.item.value)).toBeNull()
    expect(shareKind({ ...readOnlyFile('/one'), disabled: true })).toBeNull()
    await expect(control.link(host.item.value!, 'upload', live.managementId)).rejects.toThrow()
    await host.generateLink()
    expect(requests('link')).toHaveLength(1)
    host.open('edit', host.selected.value)
    await host.saveResource({ ...directory, disabled: false })
    expect(host.item.value).toEqual({ ...directory, disabled: false })
    expect(shareKind(host.item.value)).toBe('upload')
    expect(requests('stop')).toHaveLength(0)
    host.open('settings')
    host.setHost('127.0.0.1')
    host.open('edit', host.selected.value)
    await host.saveResource({ ...directory, disabled: true })
    expect(host.dirty.value).toBe(true)
    expect(requests('save')).toHaveLength(2)
  })

  it('签发前未能读取状态，不发送创建请求，也不提示可能已创建', async () => {
    await connect()
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError('offline'))
    await host.generateLink()
    expect(requests('link')).toHaveLength(0)
    expect(host.connectionError.value).toContain('无法连接')
    expect(host.error.value).toBe('')
    expect(host.sharePath.value).toBe('')
  })

  it('发出请求后连接中断不自动重发，恢复轮询后仍保留核对提醒', async () => {
    await connect()
    onLink = () => { throw new TypeError('offline') }
    await host.generateLink()
    expect(host.error.value).toContain('未能确认临时链接是否已创建')
    expect(host.sharePath.value).toBe('')
    await host.refresh()
    expect(host.error.value).toContain('「链接」')
    expect(requests('link')).toHaveLength(1)
  })

  it.each(['创建请求', '签发后核对'])('%s时会话失效，只提示重新打开主控', async phase => {
    await connect()
    const denied = new Response(null, { status: 401 })
    if (phase === '创建请求') vi.mocked(fetch).mockResolvedValueOnce(Response.json(live)).mockResolvedValueOnce(denied)
    else onLink = () => { vi.mocked(fetch).mockResolvedValueOnce(denied) }
    await host.generateLink()
    expect(host.expired.value).toBe(true)
    expect(sessionStorage.length).toBe(0)
    expect(host.connectionError.value).toContain('重新打开控制中心')
    expect(host.error.value).toBe('')
    expect(host.sharePath.value).toBe('')
  })

  it('省略 disabled 等同 false，但签发过程中被暂停就撤下选择和链接', async () => {
    await connect()
    live.settings.resources[0].disabled = false
    await host.refresh()
    expect(host.selected.value).toBe(0)
    onLink = () => { live.settings.resources[0].disabled = true }
    await host.generateLink()
    expect(requests('link')).toHaveLength(1)
    expect(host.error.value).toContain('未能确认临时链接是否已创建')
    expect(host.selected.value).toBe(-1)
    expect(host.sharePath.value).toBe('')
  })

  it('签发前后分别检查代际与资源，不能误用同 ID 替换项', async () => {
    live.settings = accounts
    await connect()
    await host.generateLink({ ttlMinutes: 60, maxUses: 2 })
    expect(body('link')).toEqual({ id: 'a', expected: accounts.resources[0], kind: 'download', managementId: 'first', ttlMinutes: 60, maxUses: 2 })
    expect(host.sharePath.value).toBe('/share/key')
    live.settings.resources[0].allowDownload = false
    await host.generateLink()
    expect(requests('link')).toHaveLength(1)
    expect(host.sharePath.value).toBe('')
    live.settings.resources[0].allowDownload = true
    await host.refresh()
    expect(host.selected.value).toBe(-1)
    host.selectResource(0)
    onLink = () => { live.managementId = 'second' }
    await host.generateLink()
    expect(requests('link')).toHaveLength(2)
    expect(host.sharePath.value).toBe('')
    expect(host.selected.value).toBe(-1)
  })

  it.each([
    { label: '错误 ID', mismatch: { id: 'other' } },
    { label: '旧 ID', mismatch: { id: 'a' } },
    { label: '错误原路径', mismatch: { inputPath: '/other' } },
    { label: '错误规范路径', mismatch: { path: '/other' } },
  ])('保存回执含 $label 时不回退到同名同路径的新增项', async ({ mismatch }) => {
    live.settings.revision = 'before'
    await connect()
    const draft = readOnlyFile('/three')
    const receipt = { id: 'assigned', inputPath: draft.path, path: draft.path, ...mismatch }
    vi.spyOn(control, 'save').mockImplementationOnce(async () => {
      live.settings.revision = 'after'
      live.settings.resources.unshift({ ...draft, id: 'assigned' })
      return { ok: true, added: [receipt] }
    })
    expect(await host.saveResource(draft)).toBeUndefined()
    expect(host.selected.value).toBe(-1)
    expect(host.undoable.value).toBeUndefined()
    expect(draft).toEqual(readOnlyFile('/three'))
  })

  it('回执不能替代对规范路径、权限和账号范围的复核', async () => {
    live.settings = accounts
    await connect()
    const draft = { ...readOnlyFile('/alias'), accountAccess: { mode: 'selected' as const, members: ['alice'] } }
    const receipt = { id: 'assigned', inputPath: draft.path, path: '/canonical' }
    vi.spyOn(control, 'save').mockImplementationOnce(async () => {
      live.settings.revision = 'after'
      live.settings.resources.unshift({ ...draft, id: receipt.id, path: receipt.path, accountAccess: { mode: 'all' } })
      return { ok: true, added: [receipt] }
    })
    expect(await host.saveResource(draft)).toBeUndefined()
    expect(host.item.value).toBeUndefined()
    expect(host.undoable.value).toBeUndefined()
  })

  it('先确认再逐个导入，保存失败后复用副本，成功后按新 ID 确认选择', async () => {
    await connect()
    const files = [new File(['a'], 'A'), new File(['b'], 'B')]
    let resolve!: (value: { path: string }) => void
    const copy = vi.spyOn(control, 'importFile')
      .mockImplementationOnce(() => new Promise(done => { resolve = done }))
      .mockResolvedValueOnce({ path: '/copies/B' })
    host.offerImport(files)
    expect(copy).not.toHaveBeenCalled()
    failSave = true
    const saving = host.importCopy()
    expect(copy).toHaveBeenCalledTimes(1)
    resolve({ path: '/copies/A' })
    expect(await saving).toBeUndefined()
    expect(host.panel.value).toBe('import')
    expect(host.settings.value?.resources).toHaveLength(2)
    failSave = false
    const additions = await host.importCopy()
    expect(additions?.map(entry => entry.path)).toEqual(['/copies/A', '/copies/B'])
    expect(additions?.[0]).toBe(host.item.value)
    expect(copy).toHaveBeenCalledTimes(2)
    expect(host.item.value).toMatchObject({ id: 'new2', path: '/copies/A' })
    expect(host.settings.value?.resources).toHaveLength(4)
  })

  it.each([0, 1])('右键查看已有文件 %i，不覆盖原错误、修改权限或阻塞下一项', async index => {
    const file = live.settings.resources[index]
    file.disabled = true
    file.allowDownload = false
    pendingFiles = [file.path, '/next']
    await connect()
    host.error.value = '上一次操作失败。'
    const existing = host.pendingResource.value
    expect(existing).toEqual(file)
    const targets = await host.acceptPending()
    await flushPromises()
    expect(targets?.[0]).toBe(existing)
    expect(host.item.value).toBe(existing)
    expect(host.error.value).toBe('上一次操作失败。')
    expect(host.notice.value).toBe('')
    expect(host.undoable.value).toBeUndefined()
    expect(host.system.value?.pendingFile).toBe('/next')
    expect(host.pendingResource.value).toBeUndefined()
    expect(requests('save')).toHaveLength(0)
  })

  it('右键新增未能核实返回项时不定位、不消费下一项，也不把同路径目录当成文件', async () => {
    live.settings.resources[0].type = 'directory'
    pendingFiles = ['/one', '/next']
    await connect()
    expect(host.pendingResource.value).toBeUndefined()
    vi.spyOn(control, 'save').mockResolvedValueOnce({ ok: true })
    expect(await host.acceptPending()).toBeUndefined()
    expect(host.selected.value).toBe(-1)
    expect(host.system.value?.pendingFile).toBe('/one')
    expect(requests('system')).toHaveLength(1)
    expect(host.undoable.value).toBeUndefined()
  })

  it('右键原件须核实选定的账号范围才消费待处理项；回读为全员时不认领', async () => {
    live.settings = accounts
    pendingFiles = ['/report', '/next']
    await connect()
    await host.acceptPending()
    expect(host.panel.value).toBe('original')
    await host.saveAudience({ mode: 'selected', members: [] })
    host.ignorePending()
    expect(requests('save')).toHaveLength(0)
    vi.spyOn(control, 'save').mockImplementationOnce(async () => {
      live.settings.resources.push({ ...readOnlyFile('/report'), id: 'other' })
      return { ok: true, added: [{ inputPath: '/report', path: '/report', id: 'other' }] }
    })
    expect(await host.saveAudience({ mode: 'selected', members: ['alice'] })).toBeUndefined()
    expect(host.selected.value).toBe(-1)
    expect(host.undoable.value).toBeUndefined()
    expect(host.system.value?.pendingFile).toBe('/report')
    expect(requests('system')).toHaveLength(1)
  })

  it('原件待确认时被另一窗口添为暂停项，不重复添加、恢复或改访问范围', async () => {
    live.settings = accounts
    pendingFiles = ['/report', '/next']
    await connect()
    await host.acceptPending()
    accounts.resources.push({ ...readOnlyFile('/report'), id: 'other', disabled: true })
    await host.refresh()
    await host.saveAudience({ mode: 'all' })
    expect(host.error.value).toContain('重新打开')
    expect(host.system.value?.pendingFile).toBe('/report')
    host.open()
    const found = await host.acceptPending()
    await flushPromises()
    expect(found?.[0]).toMatchObject({ id: 'other', disabled: true })
    expect(host.system.value?.pendingFile).toBe('/next')
    expect(requests('save')).toHaveLength(0)
  })

  it('系统发送的文件依次处理，停止等待时快速刷新', async () => {
    pendingFiles = ['/three', '/four']
    live.active = 1
    await connect()
    await host.refresh()
    expect(requests('system')).toHaveLength(1)
    expect(requests('save')).toHaveLength(0)
    await host.acceptPending()
    await flushPromises()
    expect(host.item.value?.path).toBe('/three')
    expect(host.system.value?.pendingFile).toBe('/four')
    host.ignorePending()
    await host.stop()
    expect(host.panel.value).toBe('stop')
    await host.stop()
    expect(host.locked.value).toBe(true)
    live.stopping = false
    await vi.advanceTimersByTimeAsync(60)
    expect(host.locked.value).toBe(false)
  })

  it('无需等待传输的停服也按短间隔确认，随后每 800 毫秒刷新一次', async () => {
    await connect()
    vi.spyOn(control, 'command').mockImplementationOnce(async () => {
      live.running = false
      live.stopping = true
    })
    await host.stop()
    expect(host.panel.value).toBeUndefined()
    for (const delay of [60, 120, 250, 500, 800, 800]) {
      const count = requests('state').length
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(requests('state')).toHaveLength(count)
      await vi.advanceTimersByTimeAsync(1)
      expect(requests('state')).toHaveLength(count + 1)
    }
  })

  it('排空期间可从传输面板立即停止，不再弹窗，并重新快速确认状态', async () => {
    live.active = 1
    await connect()
    await host.stop()
    await host.stop()
    host.open('transfers')
    await vi.advanceTimersByTimeAsync(1000)
    await Promise.all([host.stop(true), host.stop(true)])
    expect(requests('stop-now')).toHaveLength(1)
    expect(host.panel.value).toBe('transfers')
    live.stopping = false
    await vi.advanceTimersByTimeAsync(60)
    expect(host.locked.value).toBe(false)
  })

  it('有任务可立即停止；首次未选数据位置时仍可退出', async () => {
    live.active = 1
    await connect()
    await host.stop()
    await host.stop(true)
    expect(requests('stop-now')).toHaveLength(1)
    wrapper?.unmount()
    root = ''
    await connect()
    await host.quit()
    expect(host.exited.value).toBe(true)
  })

  it('等待退出时允许重新打开传输列表并取消，确认退出才清空会话', async () => {
    await connect()
    let finish!: (value: Response) => void
    vi.mocked(fetch).mockImplementationOnce(() => new Promise(done => { finish = done }))
    const leaving = host.quit()
    expect(host.waitingForExit.value).toBe(true)
    host.open()
    host.open('transfers')
    expect(host.panel.value).toBe('transfers')
    await Promise.all([host.stop(true), host.stop(true)])
    expect(requests('stop-now')).toHaveLength(1)
    expect(host.pending.value).toBe('quit')
    expect(host.panel.value).toBe('transfers')
    await control.cancel('transfer')
    expect(body('cancel')).toEqual({ id: 'transfer' })
    finish(Response.json({ ok: true }))
    await leaving
    await expect(control.inbox()).rejects.toBeInstanceOf(SessionError)
  })

  it('退出回执比并发强停先丢失，已发送的强停仍只执行一次，清理期间不能再次退出或开启共享', async () => {
    live.active = 1
    await connect()
    let loseQuit!: (reason: Error) => void
    let finishStop!: (value: Response) => void
    const command = vi.spyOn(control, 'command')
      .mockImplementationOnce(() => new Promise<Response>((_, reject) => { loseQuit = reject }))
      .mockImplementationOnce(() => new Promise<Response>(resolve => { finishStop = resolve }))
    const leaving = host.quit()
    const stopping = host.stop(true)
    Object.assign(live, { running: false, stopping: true, exiting: true, waitingForTransfers: true, managementId: '' })
    loseQuit(new TypeError('offline'))
    await leaving
    expect(host.interruptDisabled.value).toBe(true)
    expect(host.stopStatus.value).toBe('正在停止共享')
    await host.stop(true)
    finishStop(Response.json({ ok: true }))
    await stopping
    await host.refresh()
    expect(host.interruptDisabled.value).toBe(true)
    Object.assign(live, { stopping: false, waitingForTransfers: false, active: 0 })
    await host.refresh()
    await Promise.all([host.quit(), host.start(), host.stop(true)])
    expect(command.mock.calls.map(([name]) => name)).toEqual(['quit', 'stop-now'])
    expect(host.exited.value).toBe(false)
  })
})
