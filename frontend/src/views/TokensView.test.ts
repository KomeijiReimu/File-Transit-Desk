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
vi.mock('@/api', () => ({ api, ApiError: class extends Error {} }))
vi.mock('vue-router', () => ({ useRoute: () => route }))
enableAutoUnmount(afterEach)

describe('分享目标路径', () => {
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
