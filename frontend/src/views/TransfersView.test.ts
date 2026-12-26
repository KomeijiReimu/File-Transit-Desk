import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import TransfersView from './TransfersView.vue'

const api = vi.hoisted(() => ({ activeTransfers: vi.fn(), cancelTransfer: vi.fn() }))
vi.mock('@/api', () => ({ api, ApiError: class extends Error {} }))
vi.mock('@/useGsapEntrance', () => ({ useGsapEntrance: vi.fn() }))
enableAutoUnmount(afterEach)

describe('全站传输', () => {
  it.each([
    ['upload', '上传', '未完成的文件需要重新上传'],
    ['download', '下载', '接收方可能需要重新开始下载'],
  ])('取消 %s 时说明作用对象与后果，仅确认后取消对应任务', async (type, kind, impact) => {
    api.activeTransfers.mockResolvedValue({ transfers: [
      { id: 'first', type, fileName: 'a.txt', cancelable: true },
      { id: 'second', type, fileName: 'b.txt', cancelable: true },
    ] })
    api.cancelTransfer.mockClear()
    const wrapper = mount(TransfersView, { global: { stubs: { teleport: true } } })
    await flushPromises()
    const card = wrapper.findAll('.transfer-card')[1]
    const cancel = card.get('.transfer-cancel')
    const description = card.get(`#${cancel.attributes('aria-describedby')}`).text()
    expect(description).toContain('b.txt')
    expect(description).toContain(kind)
    await cancel.trigger('click')
    const dialog = wrapper.get('[role="dialog"]')
    expect(dialog.get('h2').text()).toBe('取消这项传输？')
    expect(dialog.text()).toContain('b.txt')
    expect(dialog.text()).toContain(`将尝试停止${kind}`)
    expect(dialog.text()).not.toContain('立即中断')
    expect(dialog.text()).toContain(impact)
    await dialog.get('.ghost-btn').trigger('click')
    expect(api.cancelTransfer).not.toHaveBeenCalled()
    await cancel.trigger('click')
    const confirm = wrapper.get('[role="dialog"] .primary-btn')
    expect(confirm.text()).toBe('确认取消')
    await confirm.trigger('click')
    await flushPromises()
    expect(api.cancelTransfer).toHaveBeenCalledExactlyOnceWith('second')
  })
})
