import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api'
import { setCurrentSessionBinding } from '@/authEpoch'
import TokensView from './TokensView.vue'

const api = vi.hoisted(() => ({
  dirs: vi.fn().mockResolvedValue([{ id: 'desk', name: '资料', canUpload: true, canDownload: true }]),
  tokens: vi.fn().mockResolvedValue([]),
  shareOrigins: vi.fn().mockResolvedValue([]),
  createToken: vi.fn().mockResolvedValue({ token: 'sample' }),
  revokeToken: vi.fn().mockResolvedValue({ ok: true }),
  deleteToken: vi.fn().mockResolvedValue({ ok: true }),
}))
const route = vi.hoisted(() => ({ query: { dirId: 'desk', type: 'download', path: 'report' } }))
const copyToClipboard = vi.hoisted(() => vi.fn())
vi.mock('@/utils', async () => {
  const original = await vi.importActual<typeof import('@/utils')>('@/utils')
  return { ...original, copyToClipboard }
})
vi.mock('@/api', () => ({
  api,
  ApiError: class extends Error {
    status: number
    details?: unknown
    code?: string
    constructor(message: string, status: number, details?: unknown, code?: string) {
      super(message)
      this.status = status
      this.details = details
      this.code = code
    }
  },
}))
vi.mock('vue-router', () => ({ useRoute: () => route }))
enableAutoUnmount(afterEach)
beforeEach(() => setCurrentSessionBinding('first'))
afterEach(() => setCurrentSessionBinding(undefined))

describe('分享创建结果', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  async function mountForm() {
    api.tokens.mockClear()
    api.createToken.mockClear()
    route.query.type = 'download'
    const wrapper = mount(TokensView, { global: { stubs: { RouterLink: true } } })
    await flushPromises()
    return wrapper
  }

  it.each([true, false])('指定账号的位置不能创建公开链接，也不能套用路径到其他位置（还有其他位置：%s）', async other => {
    api.dirs.mockResolvedValueOnce([
      { id: 'desk', name: '资料', canDownload: true, accountAccess: { mode: 'selected', members: ['internal'] } },
      ...(other ? [{ id: 'other', name: '其他位置', canDownload: true }] : []),
    ])
    const wrapper = await mountForm()
    const form = wrapper.get('.token-create-form')
    expect(form.text()).toContain('访问范围限于指定账号和管理员，不能创建公开链接。')
    if (other) {
      expect(form.get('button[type=submit]').attributes('disabled')).toBeDefined()
      expect(form.get<HTMLInputElement>('input[aria-describedby="token-path-help token-path-error"]').element.value).toBe('')
    } else {
      expect(form.find('button[type=submit]').exists()).toBe(false)
      expect(form.get('[role=status]').text()).toContain('不能创建公开链接')
    }
    await form.trigger('submit')
    await flushPromises()
    expect(api.createToken).not.toHaveBeenCalled()
  })

  it.each([
    { address: 'http://127.1.2.3:4433', local: true },
    { address: 'https://127.example.com', local: false },
  ])('主链接与折叠地址分别标注本机限制：$address', async ({ address, local }) => {
    vi.stubEnv('VITE_PUBLIC_SHARE_ORIGIN', address)
    const alternatives = [
      { origin: 'http://localhost:5111', label: '本机域名', local: true },
      { origin: 'http://desk.localhost:5111', label: '本机子域', local: true },
      { origin: 'https://notlocalhost.example', label: '其他主机', local: false },
      { origin: 'http://[::1]:5111', label: 'IPv6 地址', local: true },
      { origin: 'http://[::ffff:127.0.0.1]:5111', label: '映射地址', local: true },
      { origin: 'https://127.example.com:5111', label: '其他域名', local: false },
      { origin: 'http://192.168.1.2:5111', label: '其他地址', local: false },
    ]
    api.shareOrigins.mockResolvedValueOnce(alternatives).mockResolvedValueOnce(alternatives)
    const wrapper = await mountForm()
    await wrapper.get('.token-create-form').trigger('submit')
    await flushPromises()
    const created = wrapper.get('.created-link')
    expect(created.get<HTMLInputElement>('input[aria-label="分享链接"]').element.value).toBe(`${address}/share/sample`)
    expect(created.find('#created-local-address').exists()).toBe(local)
    expect(created.get('button').attributes('aria-describedby')).toBe(
      local ? 'created-target created-link-label created-local-address' : 'created-target created-link-label',
    )
    if (local) expect(created.get('#created-local-address').text()).toBe('这个地址只能在本机打开。')
    for (const candidate of alternatives) {
      const input = created.get<HTMLInputElement>(`details input[aria-label="${candidate.label}"]`)
      expect(input.element.value).toBe(`${candidate.origin}/share/sample`)
      const label = created.get(`#${input.attributes('aria-describedby')}`)
      expect(label.text().includes('仅本机')).toBe(candidate.local)
    }
  })

  it.each([
    { token: 'a_B-2' },
    { url: '/t/a_B-2' },
    { link: '/share/a_B-2' },
    { url: 'https://desk.test/t/a_B-2/download' },
    { url: 'http://desk.test/t/a_B-2/upload' },
    { token: ' ', url: '/error.html', link: 'https://desk.test/share/a_B-2' },
  ])('校验期间连续提交只创建一次，识别合法明文 %j', async (response) => {
    api.createToken.mockResolvedValueOnce(response)
    const wrapper = await mountForm()
    const form = wrapper.get('.token-create-form')
    await Promise.all([form.trigger('submit'), form.trigger('submit')])
    await flushPromises()
    expect(api.createToken).toHaveBeenCalledTimes(1)
    expect(wrapper.get<HTMLInputElement>('.created-link input[aria-label="分享路径"]').element.value).toBe('/share/a_B-2')
    expect(wrapper.get<HTMLInputElement>('.created-link input[aria-label="令牌"]').element.value).toBe('a_B-2')
  })

  it.each([
    new ApiError('文件不存在。', 404),
    new ApiError('文件已变化。', 409, { stale: true }, 'file_changed'),
  ])('明确拒绝时保留业务提示，允许修正后提交：%j', async (failure) => {
    api.createToken.mockRejectedValueOnce(failure)
    const wrapper = await mountForm()
    const form = wrapper.get('.token-create-form')
    await form.trigger('submit')
    await flushPromises()
    expect(wrapper.get('[role=alert]').text()).toBe(failure.message)
    expect(api.tokens).toHaveBeenCalledTimes(1)
    await form.get('input[aria-describedby="token-path-help token-path-error"]').setValue('new.txt')
    await form.trigger('submit')
    await flushPromises()
    expect(api.createToken).toHaveBeenLastCalledWith(expect.objectContaining({ path: 'new.txt' }))
    expect(wrapper.find('.created-link').exists()).toBe(true)
  })

  it.each([
    new ApiError('登录身份已变化，本次操作未执行。', 409, { stale: true }, 'session_subject_changed'),
    new ApiError('请稍后重试。', 0), new ApiError('请稍后重试。', 503), new Error('断开连接'),
    {}, { token: ' ', url: '' }, { url: 'error' }, { url: 'https://desk.test/error?next=/share/abc' },
    { url: '/t/abc/info' }, { link: 'javascript:/share/abc' }, { url: '/share/abc/other' },
  ])('无法确认时只刷新记录，相同目标也不认定为本次创建：%j', async (result) => {
    if (result instanceof Error) api.createToken.mockRejectedValueOnce(result)
    else api.createToken.mockResolvedValueOnce(result)
    api.tokens.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 12, dirId: 'desk', path: 'report' }])
    const wrapper = await mountForm()
    const form = wrapper.get('.token-create-form')
    await form.trigger('submit')
    await flushPromises()
    expect(api.tokens).toHaveBeenCalledTimes(2)
    expect(wrapper.get('.tokens-table').text()).toContain('report')
    const alert = wrapper.get('[role=alert]')
    expect(alert.text()).toContain('无法确认「资料 · report」')
    expect(alert.text()).not.toContain('请稍后重试')
    expect(alert.text()).not.toContain('未执行')
    expect(wrapper.find('.created-link').exists()).toBe(false)
    expect(form.get('button[type=submit]').attributes('disabled')).toBeDefined()
    await form.trigger('submit')
    await alert.findAll('button').find((button) => button.text() === '刷新分享记录')!.trigger('click')
    await flushPromises()
    expect(api.tokens).toHaveBeenCalledTimes(3)
    expect(api.createToken).toHaveBeenCalledTimes(1)
    await alert.findAll('button').find((button) => button.text().includes('已了解'))!.trigger('click')
    expect(api.createToken).toHaveBeenCalledTimes(1)
    await form.trigger('submit')
    await flushPromises()
    expect(api.createToken).toHaveBeenCalledTimes(2)
    expect(wrapper.find('.created-link').exists()).toBe(true)
  })

  it.each(['撤销', '删除并失效'])('在同一位置创建两条链接，%s 只收起对应的回执', async action => {
    const old = { id: 13, dirId: 'desk', path: 'report', valid: true }
    const latest = { ...old, id: 14 }
    const wrapper = await mountForm()
    let finish!: (result: unknown) => void
    api.createToken.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    api.tokens.mockResolvedValueOnce([latest, old])
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    await wrapper.get('input[aria-describedby="token-path-help token-path-error"]').setValue('next.txt')
    finish({ id: '14', token: 'last' })
    await flushPromises()
    const perform = async (row: number) => {
      const buttons = wrapper.findAll('tbody tr')[row].findAll('button')
      await buttons.find(b => b.text() === action)!.trigger('click')
      const dialog = document.querySelector('.confirm-dialog')!
      expect(dialog.textContent).toContain(`下载 · 资料 · report · #${row ? 13 : 14}`)
      dialog.querySelector<HTMLButtonElement>('.primary-btn')!.click()
      await flushPromises()
    }
    expect(wrapper.get('#created-target').text()).toBe('下载链接已创建：资料 · report')
    expect(wrapper.get('#token-target-0').text()).toContain('资料 · #14')
    expect(wrapper.get('#token-target-1').text()).toContain('资料 · #13')
    expect(wrapper.findAll('tbody tr').map(r => r.text().includes('本次创建'))).toEqual([true, false])
    expect(wrapper.findAll('tbody tr').map(r => r.classes().includes('is-receipt'))).toEqual([true, false])
    if (action === '撤销') api.tokens.mockResolvedValueOnce([latest, { ...old, revoked: true }])
    await perform(1)
    expect(wrapper.get<HTMLInputElement>('.created-link input').element.value).toContain('/share/last')
    if (action === '撤销') api.tokens.mockRejectedValueOnce(new Error('refresh failed'))
    await perform(0)
    expect(action === '撤销' ? api.revokeToken : api.deleteToken).toHaveBeenLastCalledWith(14)
    expect(wrapper.find('.created-link').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('本次创建')
    expect(wrapper.find('tbody .is-receipt').exists()).toBe(false)
    if (action === '撤销') expect(wrapper.findAll('tbody tr')[0].text()).toContain('已撤销')
  })

  it.each([undefined, 'secret-id'])('旧记录没有可用的数字编号时不展示标识或链接明文：%j', async id => {
    api.tokens.mockResolvedValueOnce([{ id, dirId: 'desk', path: 'report', token: 'private-token', valid: true }])
    const wrapper = await mountForm()
    expect(wrapper.get('#token-target-0').text()).not.toMatch(/#|secret-id|private-token/)
    await wrapper.findAll('tbody button').find(b => b.text() === '撤销')!.trigger('click')
    const message = document.querySelector('.confirm-dialog')!.textContent
    expect(message).toContain('下载 · 资料 · report')
    expect(message).not.toMatch(/#|secret-id|private-token/)
  })

  it('新路径被明确拒绝时仍可复制上一条链接，结果不确定时不混用回执', async () => {
    const wrapper = await mountForm()
    api.createToken.mockResolvedValueOnce({ id: 31, token: 'saved' })
      .mockRejectedValueOnce(new ApiError('文件不存在。', 404))
      .mockRejectedValueOnce(new Error('断开连接'))
    const saved = { id: 31, dirId: 'desk', path: 'report' }
    api.tokens.mockResolvedValueOnce([saved]).mockResolvedValueOnce([{ ...saved, id: 32, path: 'missing.txt' }, saved])
    const form = wrapper.get('form')
    await form.trigger('submit')
    await flushPromises()
    await form.get('input[aria-describedby~="token-path-help"]').setValue('missing.txt')
    await form.trigger('submit')
    await flushPromises()
    expect(wrapper.get('[role=alert]').text()).toBe('文件不存在。')
    expect(wrapper.get('#created-target').text()).toBe('上次创建的下载链接：资料 · report')
    expect(wrapper.get<HTMLInputElement>('.created-link input').element.value).toContain('/share/saved')
    await form.trigger('submit')
    await flushPromises()
    expect(wrapper.get('[role=alert]').text()).toContain('资料 · missing.txt')
    expect(wrapper.get('#created-target').text()).toBe('上次创建的下载链接：资料 · report')
    expect(wrapper.findAll('tbody tr').map(row => row.text().includes('上次创建'))).toEqual([false, true])
    expect(wrapper.findAll('tbody tr').map(row => row.classes().includes('is-receipt'))).toEqual([false, true])
    expect(wrapper.text()).not.toContain('本次创建')
    expect(form.get('button[type=submit]').attributes('disabled')).toBeDefined()
    await wrapper.get('[role=alert]').findAll('button').find(button => button.text().includes('已了解'))!.trigger('click')
    expect(wrapper.get('#created-target').text()).toContain('上次创建')
    copyToClipboard.mockResolvedValueOnce(true)
    await wrapper.get('.created-link button').trigger('click')
    await flushPromises()
    expect(copyToClipboard).toHaveBeenLastCalledWith(expect.stringContaining('/share/saved'))
    await wrapper.findAll('tbody tr')[1].get('button').trigger('click')
    expect(document.querySelector('.confirm-dialog')!.textContent).toContain('这是上次创建的链接。')
    document.querySelector<HTMLButtonElement>('.confirm-dialog .primary-btn')!.click()
    await flushPromises()
    expect(api.revokeToken).toHaveBeenLastCalledWith(31)
    expect(wrapper.find('.created-link').exists()).toBe(false)
    expect(api.createToken).toHaveBeenCalledTimes(3)
  })

  it('撤销触发的旧刷新晚于下一次创建，不抹掉新回执和对应记录', async () => {
    const old = { id: 1, dirId: 'desk', path: 'report' }
    const latest = { ...old, id: 2 }
    let release!: (rows: unknown) => void
    api.tokens.mockResolvedValueOnce([old])
      .mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
      .mockResolvedValueOnce([latest, { ...old, revoked: true }])
    const wrapper = await mountForm()
    await wrapper.get('tbody button').trigger('click')
    document.querySelector<HTMLButtonElement>('.confirm-dialog .primary-btn')!.click()
    await flushPromises()
    expect(api.tokens).toHaveBeenCalledTimes(2)
    api.createToken.mockResolvedValueOnce({ id: 2, token: 'new-address' })
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(api.tokens).toHaveBeenCalledTimes(3)
    release([{ ...old, revoked: true }])
    await flushPromises()
    expect(wrapper.get<HTMLInputElement>('.created-link input').element.value).toContain('/share/new-address')
    expect(wrapper.findAll('tbody tr')).toHaveLength(2)
    expect(wrapper.get('tbody tr').text()).toContain('本次创建')
  })

  it('旧版回执无编号且列表无明文，删除后不再展示无法确认的链接', async () => {
    const wrapper = await mountForm()
    api.tokens.mockResolvedValueOnce([{ id: 1, dirId: 'desk', path: 'report' }])
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.find('.created-link').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('本次创建')
    await wrapper.get('tbody button.danger').trigger('click')
    expect(document.querySelector('.confirm-dialog')!.textContent).toContain('请先取消并复制')
    document.querySelector<HTMLButtonElement>('.confirm-dialog .primary-btn')!.click()
    await flushPromises()
    expect(wrapper.find('.created-link').exists()).toBe(false)
  })

  it('刷新时发现本次链接已不可用，不再提供复制或打开入口', async () => {
    const wrapper = await mountForm()
    api.createToken.mockResolvedValueOnce({ id: 15, token: 'spent' })
    api.tokens.mockResolvedValueOnce([{ id: 15, token: 'spent', valid: false, reason: 'exhausted' }])
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('已用尽')
    expect(wrapper.text()).not.toContain('复制链接')
    expect(wrapper.find('.created-link').exists()).toBe(false)
  })

  it.each(['切换身份', '卸载'])('表单校验期间%s，不再提交或刷新', async (change) => {
    const wrapper = await mountForm()
    const submitting = wrapper.get('.token-create-form').trigger('submit')
    if (change === '卸载') wrapper.unmount()
    else setCurrentSessionBinding('second')
    await submitting
    await flushPromises()
    expect(api.createToken).not.toHaveBeenCalled()
    expect(api.tokens).toHaveBeenCalledTimes(1)
  })

  it.each(['成功', '待核对', '明确拒绝', '卸载'])('创建响应返回前离开原会话，不展示旧结果或刷新：%s', async (outcome) => {
    let resolve!: (response: unknown) => void
    let reject!: (error: Error) => void
    api.createToken.mockImplementationOnce(() => new Promise((ok, fail) => { resolve = ok; reject = fail }))
    const wrapper = await mountForm()
    await wrapper.get('.token-create-form').trigger('submit')
    await flushPromises()
    expect(api.createToken).toHaveBeenCalledTimes(1)
    if (outcome === '卸载') wrapper.unmount()
    else setCurrentSessionBinding('second')
    if (outcome === '明确拒绝') reject(new ApiError('旧身份的错误', 403))
    else if (outcome === '待核对') reject(new ApiError('未执行', 409, { stale: true }, 'session_subject_changed'))
    else resolve({ token: 'first-subject-token' })
    await flushPromises()
    expect(api.tokens).toHaveBeenCalledTimes(1)
    if (outcome !== '卸载') expect(wrapper.find('.created-link, [role=alert]').exists()).toBe(false)
  })

  it('自动刷新期间更换身份，丢弃原主体的分享记录', async () => {
    const wrapper = await mountForm()
    let resolve!: (response: unknown) => void
    api.tokens.mockImplementationOnce(() => new Promise((ok) => { resolve = ok }))
    await wrapper.get('.token-create-form').trigger('submit')
    await flushPromises()
    expect(api.tokens).toHaveBeenCalledTimes(2)
    setCurrentSessionBinding('second')
    resolve([{ id: 1, path: 'private-report' }])
    await flushPromises()
    expect(wrapper.text()).not.toContain('private-report')
  })
})

describe('分享目标路径', () => {
  it.each(['', '0', '-1', '1.5'])('拒绝非正整数限制 %j，改为正整数后可以提交', async (value) => {
    api.createToken.mockClear()
    const wrapper = mount(TokensView, { attachTo: document.body, global: { stubs: { RouterLink: true } } })
    await flushPromises()
    const ttl = wrapper.get('#token-ttl')
    const uses = wrapper.get('#token-uses')
    await ttl.setValue(value)
    await uses.setValue(value)
    await wrapper.get('.token-create-form').trigger('submit')
    await flushPromises()
    expect(api.createToken).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(ttl.element)
    expect(wrapper.get('#token-ttl-error').text()).toContain('正整数')
    expect(wrapper.get('#token-uses-error').text()).toContain('正整数')
    await ttl.setValue('15')
    await uses.setValue('2')
    await wrapper.get('.token-create-form').trigger('submit')
    await flushPromises()
    expect(api.createToken).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ttlMinutes: 15, maxUses: 2 }))
  })

  it('列表复制失败时只在对应行提示重试并播报，重试成功后清除错误', async () => {
    api.tokens.mockResolvedValueOnce([
      { id: 1, dirName: '资料', path: 'a.txt', token: 'first' },
      { id: 2, dirName: '资料', path: 'b.txt', token: 'second' },
      { id: 3, dirName: '资料', path: 'c.txt', revoked: true },
    ])
    copyToClipboard.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const wrapper = mount(TokensView, { global: { stubs: { RouterLink: true } } })
    await flushPromises()
    const rows = wrapper.findAll('.tokens-table tbody tr')
    expect(rows).toHaveLength(3)
    for (const row of rows) {
      for (const button of row.findAll('button')) {
        expect(row.get(`#${button.attributes('aria-describedby')}`).text()).toContain(row.get('small').text())
      }
    }
    expect(rows[2].text()).not.toContain('复制链接')
    const copy = rows[1].get('button')
    const announcement = wrapper.get('[aria-live="polite"]')
    await copy.trigger('click')
    await flushPromises()
    expect(copyToClipboard).toHaveBeenCalledWith(expect.stringContaining('/share/second'))
    expect(rows[0].find('.copy-error').exists()).toBe(false)
    expect(rows[1].get('.copy-error').text()).toContain('复制失败，请重试')
    expect(announcement.text()).toContain('b.txt')
    expect(announcement.text()).toContain('复制失败')
    expect(wrapper.text()).not.toContain('手动')
    await copy.trigger('click')
    await flushPromises()
    expect(wrapper.find('.copy-error').exists()).toBe(false)
    expect(copy.text()).toBe('已复制')
    expect(announcement.text()).toContain('已复制')
  })

  it('创建结果中有可选中的地址时才提示手动复制，各复制键都描述目标', async () => {
    copyToClipboard.mockRejectedValueOnce(new Error('clipboard unavailable'))
    const wrapper = mount(TokensView, { global: { stubs: { RouterLink: true } } })
    await flushPromises()
    await wrapper.get('.token-create-form').trigger('submit')
    await flushPromises()
    for (const row of wrapper.findAll('.created-link .share-link-row')) {
      const ids = row.get('button').attributes('aria-describedby')?.match(/\S+/g) ?? []
      expect(ids.length).toBeGreaterThan(0)
      expect(ids).toContain('created-target')
      for (const id of ids) expect(wrapper.get(`.created-link #${id}`).text()).not.toBe('')
    }
    expect(wrapper.get<HTMLInputElement>('.share-link-input').element.value).toContain('/share/sample')
    await wrapper.get('.created-link button').trigger('click')
    await flushPromises()
    expect(wrapper.get('.created-link .copy-error').text()).toContain('手动复制')
    expect(wrapper.get('[aria-live="polite"]').text()).toContain('复制失败')
  })

  it('可用步进器或数字输入框设置限制，按钮不会把次数减到零', async () => {
    const wrapper = mount(TokensView, { global: { stubs: { RouterLink: true } } })
    await flushPromises()
    expect(wrapper.get('button[aria-label="减少可使用次数"]').attributes('disabled')).toBeDefined()
    await wrapper.get('button[aria-label="增加可使用次数"]').trigger('click')
    expect(wrapper.get<HTMLInputElement>('#token-uses').element.value).toBe('2')
    await wrapper.get('#token-ttl').setValue('15')
    await wrapper.get('button[aria-label="减少有效期"]').trigger('click')
    expect(wrapper.get<HTMLInputElement>('#token-ttl').element.value).toBe('14')
  })

  it.each(['download', 'upload'])('%s 不会向裁剪后的同名目标或旧目标发链接', async (type) => {
    route.query.type = type
    api.createToken.mockClear()
    const wrapper = mount(TokensView, { global: { stubs: { RouterLink: true } } })
    await flushPromises()
    const input = wrapper.get('input[aria-describedby="token-path-help token-path-error"]')
    const submit = async () => {
      await wrapper.get('.token-create-form').trigger('submit')
      await flushPromises()
    }
    await input.trigger('paste', { clipboardData: { getData: () => 'a\nb' } })
    await submit()
    expect(wrapper.get('#token-path-error').text()).toContain('换行')
    await input.setValue('report ')
    await submit()
    expect(wrapper.get('#token-path-error').text()).toContain('空白')
    expect(api.createToken).not.toHaveBeenCalled()
    await input.setValue('资料/报告 1.txt')
    await submit()
    expect(api.createToken).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type, path: '资料/报告 1.txt' }))
  })
})
