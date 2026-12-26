import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ShareView from './ShareView.vue'

const api = vi.hoisted(() => ({ publicTokenInfo: vi.fn(), publicUpload: vi.fn(), checkUploadOperation: vi.fn(), createPublicDownloadLease: vi.fn() }))
vi.mock('@/api', () => ({ api, ApiError: Error }))

async function mountShare() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/share/:token', component: ShareView }],
  })
  await router.push('/share/first')
  const wrapper = mount(defineComponent(() => () => h(RouterView, { key: String(router.currentRoute.value.params.token) })), {
    global: { plugins: [router] },
  })
  await flushPromises()
  return { wrapper, router }
}

async function selectFiles(wrapper: VueWrapper, ...names: string[]) {
  const input = wrapper.get('input[type=file]')
  Object.defineProperty(input.element, 'files', { value: names.map(name => new File(['x'], name)) })
  await input.trigger('change')
}

describe('ShareView upload lifecycle', () => {
  beforeEach(() => {
    api.publicTokenInfo.mockReset().mockImplementation(async () => ({ type: 'upload', valid: true }))
    api.publicUpload.mockReset().mockResolvedValue({ ok: true })
    api.checkUploadOperation.mockReset()
  })

  it('does not replace a one-use success with an expired-link error', async () => {
    const savedName = `${'report'.repeat(15)} (1).txt`
    api.publicUpload.mockResolvedValueOnce({ ok: true, fileName: savedName })
    api.publicTokenInfo.mockResolvedValueOnce({ type: 'upload', valid: true, maxUses: 1, uses: 0, dirName: '收件箱', path: '报告', dirId: 'internal' })
      .mockResolvedValueOnce({ valid: false, reason: 'exhausted' })
    const { wrapper } = await mountShare()
    await selectFiles(wrapper, 'first.txt')
    await wrapper.get('.primary-btn').trigger('click')
    await flushPromises()
    expect(wrapper.get('h1[aria-live="polite"]').text()).toBe('上传完成')
    expect(wrapper.find('.upload-summary, [role="progressbar"], .q-status').exists()).toBe(false)
    expect(wrapper.get('.upload-queue strong').text()).toBe(savedName)
    expect(wrapper.get('.upload-queue small').text()).toBe('1 B')
    expect(wrapper.get('.share-location').text()).toContain('收件箱')
    expect(wrapper.get('.share-location').text()).toContain('报告')
    expect(wrapper.text()).not.toContain('internal')
    expect(wrapper.find('.alert.error').exists()).toBe(false)
    expect(wrapper.find('input[type=file]').exists()).toBe(false)
    expect(wrapper.get('.upload-queue li').attributes('data-status')).toBe('success')
    const remove = wrapper.get('.upload-queue button')
    expect(remove.text()).toBe('移除记录')
    expect(remove.classes()).not.toContain('danger')
    expect(remove.attributes('aria-description')).toBe(savedName)
    await remove.trigger('click')
    expect(wrapper.find('.upload-queue').exists()).toBe(false)
    expect(wrapper.find('.share-location').exists()).toBe(false)
    expect(api.publicUpload).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it('keeps reusable shares open for more files without a second completion summary', async () => {
    const { wrapper } = await mountShare()
    await selectFiles(wrapper, 'first.txt', 'second.txt')
    await wrapper.get('.primary-btn').trigger('click')
    await flushPromises()
    expect(wrapper.get('h1').text()).toBe('上传完成')
    expect(wrapper.findAll('.upload-queue [data-status="success"]')).toHaveLength(2)
    expect(wrapper.find('.upload-summary, [role="progressbar"], .q-status').exists()).toBe(false)
    expect(wrapper.get('.upload-btn').attributes('disabled')).toBeUndefined()
    wrapper.unmount()
  })

  it.each(['.upload-summary .ghost-btn', '[data-status="uploading"] .q-actions button'])(
    'stops the first file without starting the next one from %s', async selector => {
      api.publicUpload.mockImplementationOnce((_token, _file, { signal, onCancelled }) => new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          onCancelled()
          reject(new Error('aborted'))
        }, { once: true })
      }))
      const { wrapper } = await mountShare()
      try {
        await selectFiles(wrapper, '第一份.txt', '第二份.txt')
        await wrapper.get('.upload-summary .primary-btn').trigger('click')
        await flushPromises()
        const stop = wrapper.get(selector)
        expect(stop.text()).toBe('停止本轮上传')
        expect(stop.attributes('aria-description')).toBe('第一份.txt')
        expect(stop.attributes('aria-describedby')).toBe('share-current-file share-stop-note')
        expect(wrapper.get('#share-current-file').text()).toBe('第一份.txt')
        expect(wrapper.get('#share-stop-note').text()).toBe('停止后，本轮剩余文件不再上传，已保存的文件会保留。')
        expect(wrapper.find('.upload-summary .primary-btn').exists()).toBe(false)
        await stop.trigger('click')
        expect(api.publicUpload.mock.calls[0][2].signal.aborted).toBe(true)
        await flushPromises()
        expect(api.publicUpload.mock.calls.map(([, file]) => file.name)).toEqual(['第一份.txt'])
        expect(wrapper.get('[data-status="cancelled"] strong').text()).toBe('第一份.txt')
        expect(wrapper.get('[data-status="cancelled"] .q-status').text()).toBe('已取消')
        expect(wrapper.get('.upload-summary [role="status"]').text()).toBe('已完成 0 / 2 · 1 个已取消 · 本轮已停止，1 个未发送')
        expect(wrapper.text()).not.toContain('失败')
        expect(wrapper.get('[data-status="queued"] strong').text()).toBe('第二份.txt')
        expect(wrapper.find('.upload-stop').exists()).toBe(false)
        expect(wrapper.get('[data-status="cancelled"] .q-actions button').text()).toBe('重试')
        const resume = wrapper.get('.upload-summary .primary-btn')
        expect(resume.text()).toBe('上传 1 项，重试 1 项')
        await resume.trigger('click')
        await flushPromises()
        expect(api.publicUpload.mock.calls.map(([, file]) => file.name)).toEqual(['第一份.txt', '第一份.txt', '第二份.txt'])
        expect(wrapper.get('h1').text()).toBe('上传完成')
      } finally {
        wrapper.unmount()
      }
    },
  )

  it('ignores old summary and row cancellation buttons after retrying the same file', async () => {
    let failFirst!: (reason: Error) => void
    api.publicUpload.mockImplementationOnce(() => new Promise((_, reject) => { failFirst = reject }))
      .mockImplementationOnce((_token, _file, options) => new Promise((_, reject) => {
        options.signal.addEventListener('abort', () => {
          options.onUnconfirmed('receipt')
          reject(new Error('aborted'))
        }, { once: true })
      }))
    const { wrapper } = await mountShare()
    try {
      await selectFiles(wrapper, '再次上传.txt')
      await wrapper.get('.primary-btn').trigger('click')
      const old = wrapper.get<HTMLButtonElement>('.upload-summary .ghost-btn')
      const oldRow = wrapper.get<HTMLButtonElement>('[data-status="uploading"] .q-actions button')
      expect(old.text()).toBe('停止本轮上传')
      expect(oldRow.text()).toBe('停止本轮上传')
      await old.trigger('pointerdown')
      failFirst(new Error('上传失败'))
      await flushPromises()
      await wrapper.get('[data-status="error"] .q-actions button').trigger('click')
      await flushPromises()

      const retry = wrapper.get<HTMLButtonElement>('.upload-summary .ghost-btn')
      const retryRow = wrapper.get<HTMLButtonElement>('[data-status="uploading"] .q-actions button')
      expect(retry.element).not.toBe(old.element)
      expect(retryRow.element).not.toBe(oldRow.element)
      expect(retry.attributes('aria-description')).toBe('再次上传.txt')
      expect(retryRow.attributes('aria-description')).toBe('再次上传.txt')
      const { signal } = api.publicUpload.mock.calls[1][2]
      old.element.click()
      oldRow.element.click()
      expect(signal.aborted).toBe(false)
      await retry.trigger('click')
      expect(signal.aborted).toBe(true)
      await flushPromises()
      expect(wrapper.find('.upload-summary .ghost-btn').exists()).toBe(false)
      expect(wrapper.text()).not.toContain('已取消')
      api.checkUploadOperation.mockResolvedValueOnce({ state: 'cancelled' })
      await wrapper.get('[data-status="unknown"] .q-actions button').trigger('click')
      await flushPromises()
      expect(wrapper.get('[data-status="cancelled"] .q-status').text()).toBe('已取消')
      expect(wrapper.get('[data-status="cancelled"] .q-actions button').text()).toBe('重试')
    } finally {
      wrapper.unmount()
    }
  })

  it('offers only the inline retry for one failed file alongside a completed file', async () => {
    api.publicUpload.mockRejectedValueOnce(new Error('上传失败'))
    const { wrapper } = await mountShare()
    await selectFiles(wrapper, 'failed.txt', 'done.txt')
    await wrapper.get('.primary-btn').trigger('click')
    await flushPromises()
    expect(wrapper.find('.upload-summary .primary-btn').exists()).toBe(false)
    const retry = wrapper.get('[data-status="error"] .q-actions button')
    expect(retry.text()).toBe('重试')
    expect(retry.attributes('aria-description')).toBe('failed.txt')
    await retry.trigger('click')
    await flushPromises()
    expect(api.publicUpload.mock.calls.map(([, file]) => file.name)).toEqual(['failed.txt', 'done.txt', 'failed.txt'])
    expect(wrapper.get('h1').text()).toBe('上传完成')
    wrapper.unmount()
  })

  it('distinguishes a mixed batch from retrying failures without resending an unconfirmed file', async () => {
    api.publicUpload.mockRejectedValueOnce(new Error('上传失败'))
      .mockImplementationOnce(async (_token, _file, options) => {
        options.onUnconfirmed('check-later')
        throw new Error('连接中断')
      })
    const { wrapper } = await mountShare()
    await selectFiles(wrapper, 'a.txt', 'unknown.txt', 'b.txt')
    await wrapper.get('.primary-btn').trigger('click')
    await flushPromises()
    expect(wrapper.get('.upload-summary .primary-btn').text()).toBe('上传 1 项，重试 1 项')
    api.publicUpload.mockRejectedValueOnce(new Error('上传失败')).mockRejectedValueOnce(new Error('上传失败'))
    await wrapper.get('.upload-summary .primary-btn').trigger('click')
    await flushPromises()
    expect(wrapper.get('.upload-summary .primary-btn').text()).toBe('重试 2 项')
    await wrapper.get('.upload-summary .primary-btn').trigger('click')
    await flushPromises()
    expect(api.publicUpload.mock.calls.map(([, file]) => file.name))
      .toEqual(['a.txt', 'unknown.txt', 'a.txt', 'b.txt', 'a.txt', 'b.txt'])
    expect(wrapper.get('[data-status="unknown"] .q-actions button').text()).toBe('查询结果')
    expect(wrapper.find('.upload-summary .primary-btn').exists()).toBe(false)
    wrapper.unmount()
  })

  it('guards token changes, never moves queued files to a different share, and ignores late responses', async () => {
    const { wrapper, router } = await mountShare()
    let resolve!: (value: { ok: boolean }) => void
    api.publicUpload.mockImplementationOnce(() => new Promise(done => { resolve = done }))
    await selectFiles(wrapper, 'private.txt', 'pending.txt')
    await wrapper.get('.primary-btn').trigger('click')
    const leaving = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(leaving)
    expect(leaving.defaultPrevented).toBe(true)
    const stay = router.push('/share/second')
    await flushPromises()
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('离开上传页面？')
    document.querySelector<HTMLButtonElement>('.confirm-actions .ghost-btn')!.click()
    await stay
    expect(router.currentRoute.value.params.token).toBe('first')
    const leave = router.push('/share/second')
    await flushPromises()
    document.querySelector<HTMLButtonElement>('.confirm-actions .primary-btn')!.click()
    await leave
    await flushPromises()
    expect(router.currentRoute.value.params.token).toBe('second')
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    resolve({ ok: true })
    await flushPromises()
    expect(api.publicUpload).toHaveBeenCalledTimes(1)
    expect(api.publicUpload.mock.calls[0][0]).toBe('first')
    expect(api.publicTokenInfo.mock.calls.map(([token]) => token)).toEqual(['first', 'second'])
    expect(wrapper.text()).not.toContain('private.txt')
    expect(wrapper.find('.upload-queue').exists()).toBe(false)
    wrapper.unmount()
  })
})

describe('ShareView opened after the last use', () => {
  it.each([undefined, 'upload', 'download'])('explains the limit and offers no transfer (type: %s)', async type => {
    api.publicTokenInfo.mockResolvedValueOnce({ valid: false, reason: 'exhausted', ...(type && { type }) })
    const { wrapper } = await mountShare()
    expect(wrapper.get('h1').text()).toBe('分享不可用')
    expect(wrapper.get(type === 'upload' ? '[role="status"]' : '[role="alert"]').text()).toBe('该分享链接已达到使用次数上限。')
    expect(wrapper.find('input[type=file], .share-actions, .upload-queue').exists()).toBe(false)
    wrapper.unmount()
  })
})

describe('ShareView downloads', () => {
  it('distinguishes unavailable content from a permanently invalid link', async () => {
    api.publicTokenInfo.mockResolvedValueOnce({ type: 'download', valid: false, reason: 'resource_unavailable' })
    const { wrapper } = await mountShare()
    expect(wrapper.text()).toContain('分享不可用')
    expect(wrapper.text()).toContain('请联系分享者')
    expect(wrapper.text()).not.toContain('已失效')
    wrapper.unmount()
  })

  it.each([[0, '0 B'], [2048, '2.0 KB']] as const)('shows the public size %i without leaking internal location fields', async (fileSize, label) => {
    api.publicTokenInfo.mockResolvedValueOnce({ type: 'download', valid: true, fileSize, dirName: '公共资料', path: '  ', dir: '/internal', dirId: 'secret-id' })
    const { wrapper } = await mountShare()
    expect(wrapper.text()).toContain(label)
    expect(wrapper.get('.share-location').text()).toContain('公共资料')
    expect(wrapper.get('.share-location').text()).not.toContain('路径')
    expect(wrapper.text()).not.toMatch(/internal|secret-id/)
    wrapper.unmount()
  })

  it('announces download initiation before refreshing the link and hides empty location details', async () => {
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {})
    api.createPublicDownloadLease.mockResolvedValueOnce({ url: '/download' })
    let refresh!: (value: { valid: boolean }) => void
    api.publicTokenInfo.mockResolvedValueOnce({ type: 'download', valid: true, dirName: ' ', path: '/private/path' })
      .mockImplementationOnce(() => new Promise(resolve => { refresh = resolve }))
    const { wrapper } = await mountShare()
    expect(wrapper.find('.share-location').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('private')
    await wrapper.get('.primary-btn').trigger('click')
    await flushPromises()
    expect(assign).toHaveBeenCalledOnce()
    expect(wrapper.text()).toContain('已发起下载，请在浏览器中查看进度')
    refresh({ valid: false })
    await flushPromises()
    expect(wrapper.text()).not.toMatch(/分享不可用|分享已失效|下载完成/)
    expect(wrapper.text()).toContain('已发起下载，请在浏览器中查看进度')
    wrapper.unmount()
  })
})
