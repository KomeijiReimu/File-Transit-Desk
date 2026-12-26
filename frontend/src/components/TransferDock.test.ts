import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import { createUploadItem, useUploadQueue, type UploadItem } from '@/composables/useUploadQueue'
import TransferDock from './TransferDock.vue'

const useSessionTransfers = vi.hoisted(() => vi.fn())
vi.mock('@/services/transferSession', () => ({ useSessionTransfers }))
vi.mock('vue-router', () => ({
  useRoute: () => ({ name: 'files' }),
  RouterLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
}))

function start(item: UploadItem) {
  item.status = 'uploading'
  item.controller = new AbortController()
  return item.controller.signal
}

function mountDock(firstName: string, secondName: string) {
  const transfers = useUploadQueue({
    acquireHold: () => () => {},
    uploadFile: async () => {},
    errorMessage: () => '上传失败。',
  })
  transfers.add(createUploadItem('first', new File(['1234'], firstName)))
  transfers.add(createUploadItem('second', new File(['5678'], secondName)))
  const [first, second] = transfers.queue.value
  start(first)
  useSessionTransfers.mockReturnValue(transfers)
  const wrapper = mount(TransferDock, { attachTo: document.body })
  return { wrapper, transfers, first, second }
}

describe('TransferDock', () => {
  it('shows the actual filename, one overall percentage and completed count through both uploads', async () => {
    const longName = `报告-${'a'.repeat(180)}-ملف.txt`
    const { wrapper, transfers, first, second } = mountDock(longName, '第二份.txt')
    const progress = wrapper.get('[role="progressbar"][aria-label="总上传进度"]')
    const expectProgress = (percent: number) => {
      expect(wrapper.get('.dock-progress-label[aria-hidden="true"]').text()).toBe('总进度')
      expect(wrapper.get('.dock-percent[aria-hidden="true"]').text()).toBe(`${percent}%`)
      expect(progress.attributes('aria-valuenow')).toBe(String(percent))
      expect(wrapper.text().match(/\d+%/g)).toEqual([`${percent}%`])
    }
    expect(wrapper.get('[role="status"]').text()).toBe('上传中')
    expect(wrapper.get('bdi.dock-filename').text()).toBe(longName)
    expect(wrapper.get('.dock-open').attributes('aria-label')).toBe('查看上传进度')
    expect(wrapper.find('.dock-disclosure').exists()).toBe(true)
    expect(wrapper.get('.dock-cancel').text()).toBe('停止本轮')
    expect(wrapper.get('.dock-cancel').attributes('aria-label')).toBe('停止本轮上传')
    expect(wrapper.get('.dock-cancel').attributes('aria-description')).toBe(longName)
    expect(wrapper.text()).toContain('已上传 0 / 2')
    expect(transfers.summary.value).toBe('上传中 0%')
    expectProgress(0)

    await wrapper.get('.dock-open').trigger('click')
    expect(wrapper.get<HTMLDialogElement>('dialog').element.open).toBe(true)
    expect(wrapper.get('dialog a[href="/upload"]').text()).toBe('查看上传')
    expect(wrapper.get('dialog li strong').text()).toBe(longName)
    expect(wrapper.text().match(/\d+%/g)).toEqual(['0%'])
    await wrapper.get('dialog footer button').trigger('click')
    expect(wrapper.get<HTMLDialogElement>('dialog').element.open).toBe(false)
    expect(first.controller?.signal.aborted).toBe(false)
    expectProgress(0)

    first.status = 'success'
    start(second)
    second.loaded = 2
    await nextTick()
    expect(wrapper.text()).not.toContain(longName)
    expect(wrapper.get('bdi.dock-filename').text()).toBe(second.file.name)
    expect(wrapper.get('.dock-cancel').attributes('aria-description')).toBe(second.file.name)
    expect(wrapper.text()).toContain('已上传 1 / 2')
    expectProgress(75)

    second.status = 'success'
    await nextTick()
    expect(wrapper.find('.dock-filename, .dock-cancel').exists()).toBe(false)
    expect(wrapper.get('[role="status"]').text()).toContain('上传完成')
    expect(wrapper.text()).toContain('已上传 2 / 2')
    expectProgress(100)
    await wrapper.get('button[aria-label="关闭上传浮窗"]').trigger('click')
    expect(wrapper.find('aside').exists()).toBe(false)
    expect(transfers.queue.value).toHaveLength(2)
    transfers.add(createUploadItem('third', new File(['new'], 'third.txt')))
    await nextTick()
    expect(wrapper.get('.dock-open').attributes('aria-label')).toBe('查看上传记录')
    await wrapper.get('.dock-open').trigger('click')
    expect(wrapper.findAll('dialog li')).toHaveLength(3)
    expect(wrapper.get('dialog li strong').text()).toBe(longName)
    wrapper.unmount()
  })

  it('explains the full batch impact and lets the current upload continue from the details sheet', async () => {
    const { wrapper, transfers, first } = mountDock('报告.txt', '下一份.txt')
    await wrapper.get('.dock-open').trigger('click')
    const stop = wrapper.get('dialog li button')
    expect(stop.text()).toBe('停止本轮上传')
    expect(stop.attributes('aria-description')).toBe(first.file.name)
    await stop.trigger('click')
    expect(wrapper.get('dialog h2').text()).toBe('停止本轮上传？')
    const description = wrapper.get('dialog').attributes('aria-describedby')
    const detail = wrapper.get(`#${description}`)
    expect(detail.get('bdi').text()).toBe(first.file.name)
    expect(detail.get('p').text()).toBe('将尝试停止当前上传，并跳过本轮后续文件。当前文件可能已保存。停止上传不会删除文件。')
    expect(wrapper.get('dialog .primary-btn').text()).toBe('确认停止')
    expect(wrapper.get('dialog [autofocus]').text()).toBe('继续上传')
    await wrapper.get('dialog [autofocus]').trigger('click')
    expect(wrapper.get('dialog').attributes('aria-describedby')).toBeUndefined()
    expect(wrapper.get('dialog h2').text()).toBe('上传进度')
    expect(transfers.stopRequested.value).toBe(false)
    expect(first.controller?.signal.aborted).toBe(false)
    wrapper.unmount()
  })

  it('never cancels a same-named successor via the old button, even before Vue patches the DOM', async () => {
    const { wrapper, first, second } = mountDock('同名.txt', '同名.txt')
    const oldButton = wrapper.get<HTMLButtonElement>('.dock-cancel').element
    first.status = 'success'
    const signal = start(second)
    oldButton.click()
    expect(signal.aborted).toBe(false)
    await nextTick()
    expect(wrapper.find('dialog .danger').exists()).toBe(false)
    const newButton = wrapper.get<HTMLButtonElement>('.dock-cancel').element
    expect(newButton).not.toBe(oldButton)
    oldButton.click()
    expect(signal.aborted).toBe(false)
    newButton.click()
    await nextTick()
    expect(signal.aborted).toBe(false)
    await wrapper.get('dialog .primary-btn.danger').trigger('click')
    expect(signal.aborted).toBe(true)
    wrapper.unmount()
  })

  it('keeps the button through progress but replaces it for a new attempt on the same item', async () => {
    const { wrapper, first, transfers } = mountDock('retry.txt', 'later.txt')
    const button = () => wrapper.get<HTMLButtonElement>('.dock-cancel').element
    const old = button()
    first.loaded = 2
    await nextTick()
    expect(button()).toBe(old)

    // 更换请求时不让 Vue 先渲染中间的失败状态，确保不能只依赖 item.id。
    first.status = 'error'
    const retry = start(first)
    old.click()
    expect(retry.aborted).toBe(false)
    await nextTick()
    expect(button()).not.toBe(old)
    old.click()
    expect(retry.aborted).toBe(false)
    expect(transfers.stopRequested.value).toBe(false)
    button().click()
    await nextTick()
    expect(retry.aborted).toBe(false)
    await wrapper.get('dialog .primary-btn.danger').trigger('click')
    expect(retry.aborted).toBe(true)
    expect(transfers.stopRequested.value).toBe(true)
    wrapper.unmount()
  })

  it('invalidates an open confirmation if the next request takes over, even with the same name', async () => {
    const { wrapper, first, second } = mountDock('附件.txt', '附件.txt')
    await wrapper.get('.dock-cancel').trigger('click')
    expect(wrapper.get('dialog strong').text()).toBe('附件.txt')
    await wrapper.get('dialog').trigger('cancel')
    expect(first.controller?.signal.aborted).toBe(false)
    await wrapper.get('.dock-cancel').trigger('click')
    const stale = wrapper.get<HTMLButtonElement>('dialog .primary-btn.danger').element
    first.status = 'success'
    const successor = start(second)
    stale.click()
    await nextTick()
    expect(wrapper.get<HTMLDialogElement>('dialog').element.open).toBe(false)
    expect(successor.aborted).toBe(false)
    wrapper.unmount()
  })

  it('counts a cancellation separately, with one neutral label and a working inline retry', async () => {
    const { wrapper, first, second } = mountDock('one.txt', 'later.txt')
    try {
      Object.assign(first, { dirName: '收件箱', path: '' })
      Object.assign(second, { dirName: '共享', path: '旅行/照片' })
      first.status = 'cancelled'
      first.controller = undefined
      await nextTick()
      expect(wrapper.get('[role="status"]').text()).toBe('1 个已取消')
      await wrapper.get('.dock-open').trigger('click')
      const row = wrapper.get('dialog [data-status="cancelled"]')
      expect(row.text().match(/已取消/g)).toHaveLength(1)
      expect(row.get('small bdi').text()).toBe('收件箱')
      expect(wrapper.get('dialog [data-status="queued"]').text()).toContain('目标位置：共享/旅行/照片')
      expect(wrapper.get('dialog').text()).not.toContain('保存到')
      expect(row.find('.field-error').exists()).toBe(false)
      expect(wrapper.text()).not.toContain('失败')
      expect(row.get('button').text()).toBe('重试')
      await row.get('button').trigger('click')
      await flushPromises()
      expect(first.status).toBe('success')
      expect(second.status).toBe('queued')
      expect(wrapper.text()).not.toContain('已取消')
    } finally {
      wrapper.unmount()
    }
  })

  it('preserves failed and unconfirmed results without a stale cancellation target', async () => {
    const { wrapper, first, second } = mountDock('one.txt', 'two.txt')
    first.status = 'error'
    second.status = 'unknown'
    await nextTick()
    expect(wrapper.get('[role="status"]').text()).toContain('1 个失败 · 1 个结果待确认')
    expect(wrapper.find('.dock-filename, .dock-cancel').exists()).toBe(false)
    expect(wrapper.find('button[aria-label="关闭上传浮窗"]').exists()).toBe(true)
    await wrapper.get('.dock-open').trigger('click')
    expect(wrapper.get('dialog [data-status="error"] button').text()).toBe('重试')
    expect(wrapper.find('dialog [data-status="unknown"] button').exists()).toBe(false)
    second.operationToken = 'check-key'
    await nextTick()
    expect(wrapper.get('dialog [data-status="unknown"] button').text()).toBe('查询结果')
    wrapper.unmount()
  })
})
