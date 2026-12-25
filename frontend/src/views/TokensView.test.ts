import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import TokensView from './TokensView.vue'

const api = vi.hoisted(() => ({
  dirs: vi.fn().mockResolvedValue([{ id: 'desk', name: '资料', canUpload: true, canDownload: true }]),
  tokens: vi.fn().mockResolvedValue([]),
  shareOrigins: vi.fn().mockResolvedValue([]),
  createToken: vi.fn().mockResolvedValue({ token: 'sample' }),
}))
const route = vi.hoisted(() => ({ query: { dirId: 'desk', type: 'download', path: 'report' } }))
const copyToClipboard = vi.hoisted(() => vi.fn())
vi.mock('@/utils', async () => {
  const original = await vi.importActual<typeof import('@/utils')>('@/utils')
  return { ...original, copyToClipboard }
})
vi.mock('@/api', () => ({ api, ApiError: class extends Error {} }))
vi.mock('vue-router', () => ({ useRoute: () => route }))
enableAutoUnmount(afterEach)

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
      expect(row.get(`#${row.get('button').attributes('aria-describedby')}`).text()).not.toBe('')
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
