import { flushPromises, mount, RouterLinkStub, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const apiMocks = vi.hoisted(() => {
  class MockApiError extends Error {
    status: number
    details?: unknown
    code?: string
    aborted: boolean

    constructor(message: string, status: number, details?: unknown, code?: string) {
      super(message)
      this.name = 'ApiError'
      this.status = status
      this.details = details
      this.code = code
      this.aborted = Boolean(details && typeof details === 'object' && 'aborted' in details && (details as { aborted?: boolean }).aborted)
    }
  }

  return {
    ApiError: MockApiError,
    dirs: vi.fn(),
    uploadLimits: vi.fn(),
    createUploadLease: vi.fn(),
    uploadByLease: vi.fn(),
  }
})

const bindingMocks = vi.hoisted(() => {
  const state = { value: undefined as string | undefined }
  return {
    state,
    currentSessionBinding: vi.fn(() => state.value),
  }
})

const sessionMocks = vi.hoisted(() => ({
  acquireUploadSessionHold: vi.fn(() => vi.fn()),
}))

vi.mock('@/api', () => ({
  ApiError: apiMocks.ApiError,
  api: {
    dirs: apiMocks.dirs,
    uploadLimits: apiMocks.uploadLimits,
    createUploadLease: apiMocks.createUploadLease,
    uploadByLease: apiMocks.uploadByLease,
  },
}))

vi.mock('@/authEpoch', () => ({
  currentSessionBinding: bindingMocks.currentSessionBinding,
}))
vi.mock('@/auth', async () => {
  const { reactive } = await import('vue')
  return { authState: reactive({ user: { sessionBinding: 'binding-a' } }) }
})

vi.mock('@/useSessionActivity', () => ({
  acquireUploadSessionHold: sessionMocks.acquireUploadSessionHold,
}))

const route = vi.hoisted(() => ({ query: {} as Record<string, string> }))
vi.mock('vue-router', () => ({ useRoute: () => route }))

import { ApiError } from '@/api'
import { authState } from '@/auth'
import { stageFiles } from '@/services/transferIntake'
import { createTransferTransport } from '@/services/transferTransport'
import UploadView from '@/views/UploadView.vue'

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function mountView() {
  const wrapper = mount(UploadView, {
    global: {
      stubs: {
        RouterLink: { template: '<a><slot /></a>' },
      },
    },
  })
  await flushPromises()
  return wrapper
}

function mountAcrossPages() {
  const visible = ref(true)
  const wrapper = mount(defineComponent(() => () => visible.value ? h(UploadView) : null), {
    global: { stubs: { RouterLink: true } },
  })
  return { wrapper, visible }
}

async function addFiles(wrapper: VueWrapper, names: string[]) {
  const input = wrapper.get('input[type="file"]')
  Object.defineProperty(input.element, 'files', {
    configurable: true,
    value: names.map((name) => new File(['data'], name)),
  })
  await input.trigger('change')
}

function button(wrapper: VueWrapper, label: string) {
  const match = wrapper.findAll('button').find((entry) => entry.text() === label)
  if (!match) throw new Error(`找不到按钮：${label}`)
  return match
}

async function reselectOnlyTarget(wrapper: VueWrapper, label: string) {
  const picker = wrapper.get('[role="combobox"][aria-label="选择保存位置"]')
  expect(picker.attributes('disabled')).toBeUndefined()
  expect(picker.attributes('aria-invalid')).toBe('true')
  expect(picker.text()).toBe('选择共享位置')
  expect(wrapper.find('#upload-target-path').exists()).toBe(false)
  expect(button(wrapper, '选择文件').attributes('disabled')).toBeDefined()
  expect(wrapper.get('input[type="file"]').attributes('disabled')).toBeDefined()
  await picker.trigger('click')
  const options = wrapper.findAll('[role="option"]')
  expect(options.map(option => option.text())).toEqual([label])
  expect(options[0].attributes('aria-selected')).toBe('false')
  await options[0].trigger('click')
  expect(picker.text()).toBe(label)
  expect(picker.attributes('aria-invalid')).toBeUndefined()
  expect(wrapper.get<HTMLInputElement>('#upload-target-path').element.value).toBe('')
  expect(button(wrapper, '选择文件').attributes('disabled')).toBeUndefined()
}

function authExpiredCalls(dispatch: ReturnType<typeof vi.spyOn>) {
  return dispatch.mock.calls.filter(([event]: [Event]) => event.type === 'ft:auth-expired')
}

describe('UploadView upload identity lifecycle', () => {
  beforeEach(() => {
    route.query = {}
    authState.user!.sessionBinding = 'binding-a'
    authState.user!.authMethod = 'account'
    bindingMocks.state.value = 'binding-a'
    bindingMocks.currentSessionBinding.mockClear()
    sessionMocks.acquireUploadSessionHold.mockReset().mockImplementation(() => vi.fn())
    apiMocks.dirs.mockReset().mockResolvedValue([{
      id: 'uploads',
      name: 'Uploads',
      label: '上传目录',
      type: 'directory',
      canUpload: true,
      allowUpload: true,
    }])
    apiMocks.uploadLimits.mockReset().mockResolvedValue({
      blockedExtensions: [],
      allowedExtensions: [],
      uploadMaxFileBytes: 1024,
      uploadMaxBytes: 2048,
    })
    apiMocks.createUploadLease.mockReset().mockResolvedValue({
      lease: 'lease-a',
      uploadUrl: '/api/files/upload-by-lease',
      rawUploadUrl: '/api/files/upload-raw-by-lease',
    })
    apiMocks.uploadByLease.mockReset().mockResolvedValue({ ok: true })
  })

  it.each([
    [{ canDownload: false }, false],
    [{ allowDownload: false }, false],
    [{ canDownload: true, allowDownload: false }, false],
    [{ canDownload: true }, true],
    [{ allowDownload: true }, true],
  ] as const)('returns to a browsable location after uploading with %o', async (permissions, readable) => {
    route.query = { dir: 'uploads', path: 'inbox' }
    apiMocks.dirs.mockResolvedValueOnce([{ id: 'uploads', name: 'Uploads', canUpload: true, ...permissions }])
    const wrapper = mount(UploadView, { global: { stubs: { RouterLink: RouterLinkStub } } })
    try {
      await flushPromises()
      const link = wrapper.getComponent(RouterLinkStub)
      expect(link.text()).toBe(readable ? '查看文件' : '返回首页')
      expect(link.props('to')).toEqual(readable
        ? { name: 'files', query: { dirId: 'uploads', path: 'inbox' } }
        : { name: 'files' })
    } finally {
      wrapper.unmount()
    }
  })

  it('管理员可以回到只收目录的原子文件夹核对文件', async () => {
    const role = authState.role
    authState.role = 'admin'
    route.query = { dirId: 'uploads', path: '旅行' }
    apiMocks.dirs.mockResolvedValueOnce([{ id: 'uploads', name: '收件箱', canUpload: true, canDownload: false }])
    const wrapper = mount(UploadView, { global: { stubs: { RouterLink: RouterLinkStub } } })
    try {
      await flushPromises()
      const link = wrapper.getComponent(RouterLinkStub)
      expect(link.text()).toBe('查看文件')
      expect(link.props('to')).toEqual({ name: 'files', query: { dirId: 'uploads', path: '旅行' } })
    } finally {
      wrapper.unmount()
      authState.role = role
    }
  })

  it.each([false, true])('keeps visitor navigation contextual before and after upload (canDownload: %s)', async canDownload => {
    authState.user!.authMethod = 'visitor'
    const path = canDownload ? 'inbox' : ''
    route.query = { dir: 'uploads', path }
    apiMocks.dirs.mockResolvedValueOnce([{ id: 'uploads', name: '收件箱', canUpload: true, canDownload }])
    stageFiles([new File(['a'], 'visitor.txt')], 'uploads', path)
    const wrapper = mount(UploadView, { global: { stubs: { RouterLink: RouterLinkStub } } })
    try {
      await flushPromises()
      expect(wrapper.findAll('h1')).toHaveLength(1)
      expect(wrapper.get('h1.visually-hidden').text()).toBe('上传')
      expect(wrapper.find('.page-header').exists()).toBe(canDownload)
      expect(wrapper.find('#upload-target-path').exists()).toBe(canDownload)
      expect(wrapper.findAllComponents(RouterLinkStub)).toHaveLength(canDownload ? 1 : 0)
      expect(wrapper.get('.upload-queue strong').text()).toBe('visitor.txt')
      await button(wrapper, '开始上传').trigger('click')
      await flushPromises()
      expect(wrapper.get('.q-file small').text()).toBe(`已保存到 收件箱${path ? `/${path}` : ''}`)
      expect(wrapper.findAllComponents(RouterLinkStub)).toHaveLength(1)
      const link = wrapper.getComponent(RouterLinkStub)
      expect(link.text()).toBe(canDownload ? '查看文件' : '返回首页')
      expect(link.props('to')).toEqual(canDownload
        ? { name: 'files', query: { dirId: 'uploads', path: 'inbox' } }
        : { name: 'files' })
      await addFiles(wrapper, ['next.txt'])
      expect(wrapper.text()).not.toContain('返回首页')
      expect(button(wrapper, '开始上传').attributes('disabled')).toBeUndefined()
    } finally {
      wrapper.unmount()
    }
  })

  it('does not send a staged visitor file to the root instead of its original subfolder', async () => {
    authState.user!.authMethod = 'visitor'
    route.query = { dir: 'uploads', path: 'original' }
    apiMocks.dirs.mockResolvedValueOnce([{ id: 'uploads', name: '收件箱', allowUpload: true, allowDownload: false }])
    stageFiles([new File(['a'], 'staged.txt')], 'uploads', 'original')
    const wrapper = await mountView()
    try {
      expect(wrapper.text()).toContain('这里不能指定子文件夹')
      expect(wrapper.find('#upload-target-path, .upload-queue').exists()).toBe(false)
      expect(apiMocks.createUploadLease).not.toHaveBeenCalled()
      await addFiles(wrapper, ['fresh.txt'])
      await button(wrapper, '开始上传').trigger('click')
      await flushPromises()
      expect(apiMocks.createUploadLease).toHaveBeenCalledTimes(1)
      expect(apiMocks.createUploadLease.mock.calls[0][0]).toMatchObject({ fileName: 'fresh.txt', path: '' })
    } finally {
      wrapper.unmount()
    }
  })

  it('shows staged names and their pinned destination before confirmation, keeping limits and new-file settings available', async () => {
    route.query = { dir: 'uploads', path: '旅行' }
    apiMocks.dirs.mockResolvedValueOnce([{ id: 'uploads', name: '收件箱', canDownload: false, canUpload: true }])
    stageFiles([new File(['a'], '海边.jpg'), new File(['b'], '行程.txt')], 'uploads', '旅行')
    const wrapper = await mountView()
    try {
      const start = button(wrapper, '开始上传')
      const rows = wrapper.findAll('.upload-queue li')
      expect(rows.map(row => row.get('strong').text())).toEqual(['海边.jpg', '行程.txt'])
      expect(start.attributes('disabled')).toBeUndefined()
      expect(apiMocks.createUploadLease).not.toHaveBeenCalled()
      expect(wrapper.get('.upload-limits').text()).toMatch(/单文件上限.*单次上传上限/)
      expect(wrapper.get('.upload-target-card').text()).toContain('更改位置只影响新添加的文件')
      await wrapper.get('#upload-target-path').setValue('下次上传')
      for (const row of rows) {
        expect(row.text()).toContain('保存到 收件箱/旅行')
        expect(row.element.compareDocumentPosition(start.element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      }
      expect(start.element.compareDocumentPosition(wrapper.get('.upload-target-card').element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    } finally {
      wrapper.unmount()
    }
  })

  it('replaces Start with the completion receipt and restores it for another selection', async () => {
    const savedName = `${'photo'.repeat(20)} (1).jpg`
    apiMocks.uploadByLease.mockResolvedValueOnce({ ok: true, fileName: savedName })
    route.query = { dir: 'uploads', path: '旅行' }
    const wrapper = await mountView()
    try {
      await addFiles(wrapper, ['photo.jpg'])
      await button(wrapper, '开始上传').trigger('click')
      await flushPromises()
      expect(wrapper.get('.upload-panel h2[aria-live="polite"]').text()).toBe('上传完成，共 1 个文件。')
      expect(wrapper.find('.upload-summary, [role="progressbar"], .q-status').exists()).toBe(false)
      const receipt = wrapper.get('.upload-queue [data-status="success"]')
      expect(receipt.get('strong').text()).toBe(savedName)
      expect(receipt.text()).toContain('已保存到 上传目录/旅行')
      expect(receipt.text()).toContain('原文件名：photo.jpg')
      expect(receipt.text()).toContain('4 B')
      expect(receipt.get('button').text()).toBe('移除记录')
      expect(receipt.get('button').classes()).not.toContain('danger')
      expect(receipt.get('button').attributes('aria-description')).toBe(savedName)
      expect(button(wrapper, '选择文件').attributes('disabled')).toBeUndefined()
      await addFiles(wrapper, ['second.txt'])
      expect(button(wrapper, '开始上传').attributes('disabled')).toBeUndefined()
      expect(receipt.get('.q-status').text()).toBe('已完成')
      expect(wrapper.get('[data-status="queued"] .q-actions button').text()).toBe('移除')
      await button(wrapper, '移除记录').trigger('click')
      expect(wrapper.find('[data-status="success"]').exists()).toBe(false)
      expect(wrapper.get('[data-status="queued"]').text()).toContain('second.txt')
      expect(apiMocks.createUploadLease).toHaveBeenCalledTimes(1)
    } finally {
      wrapper.unmount()
    }
  })

  it('rejects a multiline paste without adding files to the previous target', async () => {
    const wrapper = await mountView()
    const input = wrapper.get('#upload-target-path')
    await input.setValue('previous')
    await input.trigger('paste', { clipboardData: { getData: () => 'a\nb' } })
    await addFiles(wrapper, ['wrong.txt'])
    expect(wrapper.get('#upload-path-error').text()).toContain('换行')
    expect(wrapper.text()).not.toContain('wrong.txt')
    await input.setValue('资料 1')
    expect(wrapper.find('#upload-path-error').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each(['.upload-summary .ghost-btn', '[data-status="uploading"] .q-actions button'])(
    'stops the first file without starting the next one from %s', async selector => {
      apiMocks.uploadByLease.mockImplementationOnce((_lease, _file, { signal, onCancelled }) => new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          onCancelled()
          reject(new ApiError('aborted', 0, { aborted: true }))
        }, { once: true })
      }))
      const wrapper = await mountView()
      try {
        await addFiles(wrapper, ['第一份.txt', '第二份.txt'])
        await button(wrapper, '开始上传').trigger('click')
        await flushPromises()
        const stop = wrapper.get(selector)
        expect(stop.text()).toBe('停止本轮上传')
        expect(stop.attributes('aria-description')).toBe('第一份.txt')
        expect(stop.attributes('aria-describedby')).toBe('upload-current-file upload-stop-note')
        expect(wrapper.get('#upload-current-file').text()).toBe('第一份.txt')
        expect(wrapper.get('#upload-stop-note').text()).toBe('停止后，本轮剩余文件不再上传，已保存的文件会保留。')
        expect(wrapper.find('.upload-summary .primary-btn').exists()).toBe(false)
        await stop.trigger('click')
        expect(apiMocks.uploadByLease.mock.calls[0][2].signal.aborted).toBe(true)
        await flushPromises()
        expect(apiMocks.createUploadLease.mock.calls.map(([request]) => request.fileName)).toEqual(['第一份.txt'])
        expect(apiMocks.uploadByLease).toHaveBeenCalledOnce()
        expect(wrapper.get('[data-status="cancelled"] strong').text()).toBe('第一份.txt')
        expect(wrapper.get('[data-status="cancelled"] .q-status').text()).toBe('已取消')
        expect(wrapper.get('.upload-summary [role="status"]').text()).toBe('已完成 0 / 2 · 1 个已取消 · 本轮已停止，1 个未发送')
        expect(wrapper.text()).not.toContain('失败')
        expect(wrapper.get('[data-status="queued"] strong').text()).toBe('第二份.txt')
        expect(wrapper.find('.upload-stop').exists()).toBe(false)
        await button(wrapper, '重试').trigger('click')
        await flushPromises()
        expect(apiMocks.createUploadLease.mock.calls.map(([request]) => request.fileName)).toEqual(['第一份.txt', '第一份.txt'])
        expect(wrapper.get('[data-status="success"] strong').text()).toBe('第一份.txt')
        expect(wrapper.text()).not.toContain('本轮已停止')
        expect(wrapper.get('[data-status="queued"] strong').text()).toBe('第二份.txt')
      } finally {
        wrapper.unmount()
      }
    },
  )

  it('does not redirect a pending cancel click to the next upload', async () => {
    const first = deferred<{ ok: boolean }>()
    const second = deferred<{ ok: boolean }>()
    apiMocks.uploadByLease.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const wrapper = await mountView()
    try {
      await addFiles(wrapper, ['第一份.txt', '第二份.txt'])
      await button(wrapper, '开始上传').trigger('click')
      await flushPromises()
      const old = wrapper.get<HTMLButtonElement>('.upload-summary .ghost-btn')
      const oldRow = wrapper.get<HTMLButtonElement>('[data-status="uploading"] .q-actions button')
      expect(old.attributes('aria-description')).toBe('第一份.txt')
      expect(oldRow.attributes('aria-description')).toBe('第一份.txt')
      await old.trigger('pointerdown')
      first.resolve({ ok: true })
      await flushPromises()

      const current = wrapper.get<HTMLButtonElement>('.upload-summary .ghost-btn')
      const currentRow = wrapper.get<HTMLButtonElement>('[data-status="uploading"] .q-actions button')
      expect(current.element).not.toBe(old.element)
      expect(currentRow.element).not.toBe(oldRow.element)
      expect(current.attributes('aria-description')).toBe('第二份.txt')
      expect(currentRow.attributes('aria-description')).toBe('第二份.txt')
      const { signal } = apiMocks.uploadByLease.mock.calls[1][2]
      old.element.click()
      oldRow.element.click()
      expect(signal.aborted).toBe(false)
      await current.trigger('click')
      expect(signal.aborted).toBe(true)
      expect(apiMocks.uploadByLease.mock.calls[0][2].signal.aborted).toBe(false)
      apiMocks.uploadByLease.mock.calls[1][2].onCancelled()
      second.reject(new ApiError('aborted', 0, { aborted: true }))
      await flushPromises()
      expect(wrapper.get('[data-status="cancelled"] strong').text()).toBe('第二份.txt')
      expect(wrapper.get('[data-status="success"] strong').text()).toBe('第一份.txt')
    } finally {
      wrapper.unmount()
    }
  })

  it.each([
    ['cancelled', 'cancelled'], ['legacy', 'cancelled'], ['failed', 'error'], ['committing', 'unknown'], ['completed', 'success'],
  ])('uses the %s receipt when stopped during lease acquisition', async (outcome, expected) => {
    const lease = deferred<object>()
    const publicRequest = vi.fn().mockResolvedValue({ state: outcome, fileName: 'saved.txt' })
    const transport = createTransferTransport({ ApiError, publicRequest, publicLease: vi.fn(), apiError: vi.fn(), responsePayload: vi.fn() })
    apiMocks.createUploadLease.mockReturnValueOnce(lease.promise)
    apiMocks.uploadByLease.mockImplementationOnce(transport.uploadByLease)
    const wrapper = await mountView()
    try {
      await addFiles(wrapper, ['first.txt', 'later.txt'])
      await button(wrapper, '开始上传').trigger('click')
      await wrapper.get('.upload-summary .ghost-btn').trigger('click')
      lease.resolve({ lease: 'lease', uploadUrl: '/api/files/upload-by-lease', operationToken: outcome === 'legacy' ? undefined : 'receipt' })
      await flushPromises()
      if (outcome === 'legacy') expect(publicRequest).not.toHaveBeenCalled()
      else expect(publicRequest).toHaveBeenCalledWith(expect.stringMatching(/\/upload-operation\/cancel$/), expect.objectContaining({ method: 'POST' }))
      expect(wrapper.get('.upload-queue li').attributes('data-status')).toBe(expected)
      expect(wrapper.get('[data-status="queued"] strong').text()).toBe('later.txt')
      expect(apiMocks.createUploadLease).toHaveBeenCalledOnce()
      if (expected !== 'cancelled') expect(wrapper.text()).not.toContain('已取消')
      if (expected === 'success') expect(wrapper.get('[data-status="success"] strong').text()).toBe('saved.txt')
    } finally {
      wrapper.unmount()
    }
  })

  it('blocks cancelled siblings when another retry reports a changed target', async () => {
    apiMocks.uploadByLease.mockImplementationOnce(async () => { throw new ApiError('未保存', 500) })
      .mockImplementationOnce(async (_lease, _file, { onCancelled }) => {
        onCancelled()
        throw new ApiError('aborted', 0)
      })
    const wrapper = await mountView()
    try {
      await addFiles(wrapper, ['failed.txt', 'cancelled.txt'])
      await button(wrapper, '开始上传').trigger('click')
      await flushPromises()
      expect(wrapper.get('.upload-summary [role="status"]').text()).toContain('1 个失败 · 1 个已取消')
      apiMocks.createUploadLease.mockRejectedValueOnce(new ApiError('已更换', 409, undefined, 'resource_version_changed'))
      await button(wrapper, '重试 2 项').trigger('click')
      await flushPromises()
      expect(wrapper.findAll('[data-status="blocked"]')).toHaveLength(2)
      expect(wrapper.text()).not.toContain('重试')
      expect(apiMocks.createUploadLease).toHaveBeenCalledTimes(3)
    } finally {
      wrapper.unmount()
    }
  })

  it('keeps the batch across page changes, pins the staged target and isolates a new subject', async () => {
    const finish = deferred<{ ok: boolean }>()
    apiMocks.uploadByLease.mockImplementationOnce(() => finish.promise)
    route.query = { dir: 'uploads', path: 'first' }
    stageFiles([new File(['a'], 'a.txt'), new File(['b'], 'b.txt')], 'uploads', 'first')
    const { wrapper, visible } = mountAcrossPages()
    await flushPromises()
    expect(wrapper.findAll('.upload-queue li')).toHaveLength(2)
    await wrapper.get('#upload-target-path').setValue('second')
    await addFiles(wrapper, ['third.txt'])
    await button(wrapper, '开始上传').trigger('click')
    await flushPromises()
    visible.value = false
    await flushPromises()
    const leave = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(leave)
    expect(leave.defaultPrevented).toBe(true)
    finish.resolve({ ok: true })
    await flushPromises()
    expect(apiMocks.createUploadLease.mock.calls.map(([payload]) => payload.path)).toEqual(['first', 'first', 'second'])
    visible.value = true
    await flushPromises()
    expect(wrapper.findAll('[data-status="success"]')).toHaveLength(3)
    visible.value = false
    await flushPromises()
    bindingMocks.state.value = 'binding-b'
    authState.user!.sessionBinding = 'binding-b'
    visible.value = true
    await flushPromises()
    expect(wrapper.find('.upload-queue').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each<Record<string, string>>([
    { dir: 'gone' },
    { dirId: 'gone' },
    { dir: 'gone', dirId: 'uploads' },
  ])('requires a fresh selection when the requested location is unavailable or ambiguous: %o', async query => {
    route.query = { ...query, path: 'private' }
    stageFiles([new File(['old'], 'staged.txt')], 'gone', 'private')
    const wrapper = await mountView()
    try {
      expect(wrapper.get('[role="alert"]').text()).toContain('原保存位置不可用')
      expect(wrapper.get('[role="alert"]').text()).toContain('文件不会自动发到别处')
      const dropzone = wrapper.get('.dropzone')
      await dropzone.trigger('dragover')
      expect(dropzone.classes()).not.toContain('over')
      await dropzone.trigger('drop', { dataTransfer: { files: [new File(['drop'], 'dropped.txt')] } })
      await addFiles(wrapper, ['before-selection.txt'])
      expect(wrapper.find('.upload-queue').exists()).toBe(false)
      expect(apiMocks.createUploadLease).not.toHaveBeenCalled()
      expect(apiMocks.uploadByLease).not.toHaveBeenCalled()
      await reselectOnlyTarget(wrapper, '上传目录')
      expect(wrapper.find('[role="alert"], .upload-queue').exists()).toBe(false)
      await addFiles(wrapper, ['fresh.txt'])
      await button(wrapper, '开始上传').trigger('click')
      await flushPromises()
      expect(apiMocks.createUploadLease).toHaveBeenCalledOnce()
      expect(apiMocks.createUploadLease.mock.calls[0][0]).toMatchObject({ dirId: 'uploads', path: '', fileName: 'fresh.txt' })
    } finally {
      wrapper.unmount()
    }
  })

  it('defaults only to the first writable directory when no destination was requested', async () => {
    apiMocks.dirs.mockResolvedValueOnce([
      { id: 'readonly', name: '只读', canUpload: true, readonly: true },
      { id: 'denied', name: '禁止', canUpload: true, allowUpload: false },
      { id: 'conflict', name: '冲突', canUpload: false, allowUpload: true },
      { id: 'file', name: '单文件', type: 'file', canUpload: true },
      { id: 'first', name: '收件箱', allowUpload: true, resourceVersion: 'v1' },
      { id: 'second', name: '其他', canUpload: true },
    ])
    const wrapper = await mountView()
    try {
      const picker = wrapper.get('[role="combobox"]')
      expect(picker.text()).toBe('收件箱')
      await picker.trigger('click')
      expect(wrapper.findAll('[role="option"]').map(option => option.text())).toEqual(['收件箱', '其他'])
      await picker.trigger('keydown', { key: 'Escape' })
      await wrapper.get('.dropzone').trigger('drop', { dataTransfer: { files: [new File(['file'], 'quick.txt')] } })
      await button(wrapper, '开始上传').trigger('click')
      await flushPromises()
      expect(apiMocks.createUploadLease.mock.calls[0][0]).toMatchObject({ dirId: 'first', resourceVersion: 'v1', path: '', fileName: 'quick.txt' })
    } finally {
      wrapper.unmount()
    }
  })

  it('rejects a staged drop when the directory ID now refers to a different location', async () => {
    route.query = { dir: 'uploads', path: 'inbox' }
    apiMocks.dirs.mockResolvedValue([{ id: 'uploads', name: 'Replacement', canUpload: true, resourceVersion: 'new' }])
    stageFiles([new File(['data'], 'private.txt')], 'uploads', 'inbox', 'old')
    const wrapper = await mountView()
    try {
      expect(wrapper.text()).toContain('共享位置已变')
      expect(wrapper.find('.upload-queue').exists()).toBe(false)
      expect(apiMocks.createUploadLease).not.toHaveBeenCalled()
      await reselectOnlyTarget(wrapper, 'Replacement')
      await addFiles(wrapper, ['fresh.txt'])
      await button(wrapper, '开始上传').trigger('click')
      await flushPromises()
      expect(apiMocks.createUploadLease).toHaveBeenCalledOnce()
      expect(apiMocks.createUploadLease.mock.calls[0][0]).toMatchObject({ dirId: 'uploads', resourceVersion: 'new', path: '', fileName: 'fresh.txt' })
    } finally {
      wrapper.unmount()
    }
  })

  it('restores a queued subfolder only while its directory version still matches', async () => {
    route.query = { dir: 'uploads', path: 'private' }
    apiMocks.dirs.mockResolvedValue([{ id: 'uploads', name: '原目录', canUpload: true, resourceVersion: 'old' }])
    const { wrapper, visible } = mountAcrossPages()
    try {
      await flushPromises()
      await addFiles(wrapper, ['pinned.txt'])
      visible.value = false
      await flushPromises()
      route.query = {}
      visible.value = true
      await flushPromises()
      expect(wrapper.get<HTMLInputElement>('#upload-target-path').element.value).toBe('private')
      visible.value = false
      await flushPromises()
      apiMocks.dirs.mockResolvedValueOnce([{ id: 'uploads', name: '新目录', canUpload: true, resourceVersion: 'new' }])
      visible.value = true
      await flushPromises()
      expect(wrapper.get('[role="alert"]').text()).toContain('共享位置已变')
      await reselectOnlyTarget(wrapper, '新目录')
      expect(wrapper.get('.upload-queue li').text()).toContain('保存到 原目录/private')
      expect(apiMocks.createUploadLease).not.toHaveBeenCalled()
    } finally {
      wrapper.unmount()
    }
  })

  it('can still send a pinned queue when the next requested location is no longer writable', async () => {
    route.query = { dir: 'uploads', path: 'safe' }
    apiMocks.dirs.mockResolvedValue([{ id: 'uploads', name: '收件箱', canUpload: true, resourceVersion: 'v1' }])
    const { wrapper, visible } = mountAcrossPages()
    try {
      await flushPromises()
      await addFiles(wrapper, ['pinned.txt'])
      visible.value = false
      await flushPromises()
      route.query = { dirId: 'restricted', path: 'private' }
      apiMocks.dirs.mockResolvedValueOnce([
        { id: 'restricted', name: '已禁用', allowUpload: false, canUpload: true },
        { id: 'uploads', name: '收件箱', canUpload: true, resourceVersion: 'v1' },
      ])
      stageFiles([new File(['data'], 'restricted.txt')], 'restricted', 'private')
      visible.value = true
      await flushPromises()
      expect(wrapper.get('[role="combobox"]').text()).toBe('选择共享位置')
      expect(button(wrapper, '选择文件').attributes('disabled')).toBeDefined()
      expect(button(wrapper, '开始上传').attributes('disabled')).toBeUndefined()
      await button(wrapper, '开始上传').trigger('click')
      await flushPromises()
      expect(apiMocks.createUploadLease).toHaveBeenCalledOnce()
      expect(apiMocks.createUploadLease.mock.calls[0][0]).toMatchObject({ dirId: 'uploads', resourceVersion: 'v1', path: 'safe', fileName: 'pinned.txt' })
      expect(wrapper.get('[data-status="success"] strong').text()).toBe('pinned.txt')
    } finally {
      wrapper.unmount()
    }
  })

  it('pins the version on every item and stops the batch without rebinding rejected files', async () => {
    route.query = { dir: 'uploads', path: 'inbox' }
    const target = { id: 'uploads', name: 'Files', canUpload: true, resourceVersion: 'old' }
    apiMocks.dirs.mockResolvedValue([target])
    stageFiles([new File(['a'], 'a.txt')], 'uploads', 'inbox', 'old')
    const wrapper = await mountView()
    await addFiles(wrapper, ['b.txt', 'c.txt'])
    target.resourceVersion = 'new'
    apiMocks.createUploadLease.mockResolvedValueOnce({ lease: 'lease', uploadUrl: '/api/files/upload-by-lease' })
      .mockRejectedValueOnce(new ApiError('已更换', 409, undefined, 'resource_version_changed'))
    await button(wrapper, '开始上传').trigger('click')
    await flushPromises()
    expect(apiMocks.createUploadLease.mock.calls.map(([payload]) => payload.resourceVersion)).toEqual(['old', 'old'])
    expect(apiMocks.uploadByLease).toHaveBeenCalledTimes(1)
    expect(wrapper.text()).toContain('共享位置已变，请重新选择')
    expect(wrapper.findAll('[data-status="blocked"]')).toHaveLength(2)
    expect(wrapper.text()).not.toContain('重试')
    await button(wrapper, '刷新共享位置').trigger('click')
    await flushPromises()
    await reselectOnlyTarget(wrapper, 'Files')
    await addFiles(wrapper, ['fresh.txt'])
    await button(wrapper, '开始上传').trigger('click')
    await flushPromises()
    expect(apiMocks.createUploadLease).toHaveBeenCalledTimes(3)
    expect(apiMocks.createUploadLease).toHaveBeenLastCalledWith(expect.objectContaining({ fileName: 'fresh.txt', resourceVersion: 'new', path: '' }))
    expect(wrapper.findAll('[data-status="blocked"]')).toHaveLength(2)
    wrapper.unmount()
  })

  it('renews an ID only on manual retry after a lost lease response, not after a raw failure', async () => {
    apiMocks.createUploadLease.mockRejectedValueOnce(new ApiError('断网', 0))
    apiMocks.uploadByLease.mockRejectedValueOnce(new ApiError('未保存', 0))
    const wrapper = await mountView()
    await addFiles(wrapper, ['sample.txt'])
    await button(wrapper, '开始上传').trigger('click')
    await flushPromises()
    expect(apiMocks.createUploadLease).toHaveBeenCalledTimes(1)
    expect(apiMocks.uploadByLease).not.toHaveBeenCalled()
    expect(wrapper.find('.upload-summary .primary-btn').exists()).toBe(false)
    expect(wrapper.get('[data-status="error"] .q-actions button').text()).toBe('重试')
    await button(wrapper, '重试').trigger('click')
    await flushPromises()
    expect(wrapper.find('.upload-summary .primary-btn').exists()).toBe(false)
    await button(wrapper, '重试').trigger('click')
    await flushPromises()
    const ids = apiMocks.createUploadLease.mock.calls.map(([payload]) => payload.operationId)
    expect(ids).toHaveLength(3)
    expect(ids[0]).not.toBe(ids[1])
    expect(ids[1]).toBe(ids[2])
    wrapper.unmount()
  })

  it('counts only queued files and retryable failures, leaving unconfirmed uploads untouched', async () => {
    apiMocks.uploadByLease.mockRejectedValueOnce(new ApiError('上传失败', 500))
      .mockRejectedValueOnce(new ApiError('上传失败', 500))
      .mockImplementationOnce(async (_lease, _file, options) => {
        options.onUnconfirmed('check-later')
        throw new ApiError('连接中断', 0)
      })
    const wrapper = await mountView()
    await addFiles(wrapper, ['a.txt', 'b.txt', 'unknown.txt'])
    await button(wrapper, '开始上传').trigger('click')
    await flushPromises()
    expect(wrapper.get('.upload-summary .primary-btn').text()).toBe('重试 2 项')
    await addFiles(wrapper, ['new.txt'])
    await button(wrapper, '上传 1 项，重试 2 项').trigger('click')
    await flushPromises()
    expect(apiMocks.createUploadLease.mock.calls.map(([payload]) => payload.fileName))
      .toEqual(['a.txt', 'b.txt', 'unknown.txt', 'a.txt', 'b.txt', 'new.txt'])
    expect(wrapper.get('[data-status="unknown"] .q-actions button').text()).toBe('查询结果')
    expect(wrapper.find('.upload-summary .primary-btn').exists()).toBe(false)
    await addFiles(wrapper, ['more.txt'])
    expect(wrapper.get('.upload-summary .primary-btn').text()).toBe('上传 1 项')
    wrapper.unmount()
  })

  it('stops after a subject_changed lease failure, leaves later files pending, and does not expire the new session', async () => {
    apiMocks.createUploadLease.mockImplementationOnce(async () => {
      bindingMocks.state.value = undefined
      throw new ApiError('主体已变化', 409, undefined, 'session_subject_changed')
    })
    const dispatch = vi.spyOn(window, 'dispatchEvent')
    const wrapper = await mountView()
    await addFiles(wrapper, ['first.txt', 'second.txt'])

    await button(wrapper, '开始上传').trigger('click')
    await flushPromises()

    const items = wrapper.findAll('.upload-queue li')
    expect(apiMocks.createUploadLease).toHaveBeenCalledTimes(1)
    expect(apiMocks.uploadByLease).not.toHaveBeenCalled()
    expect(items.map((item) => item.attributes('data-status'))).toEqual(['error', 'queued'])
    expect(items[1].text()).toContain('待上传')
    expect(authExpiredCalls(dispatch)).toHaveLength(0)

    apiMocks.createUploadLease.mockClear()
    await button(wrapper, '重试').trigger('click')
    await flushPromises()
    expect(apiMocks.createUploadLease).not.toHaveBeenCalled()
    expect(apiMocks.uploadByLease).not.toHaveBeenCalled()
    expect(authExpiredCalls(dispatch)).toHaveLength(0)
    wrapper.unmount()
  })

  it('does not request a lease when Start upload is clicked without a binding', async () => {
    bindingMocks.state.value = undefined
    const wrapper = await mountView()
    await addFiles(wrapper, ['missing-binding.txt'])

    await button(wrapper, '开始上传').trigger('click')
    await flushPromises()

    expect(apiMocks.createUploadLease).not.toHaveBeenCalled()
    expect(apiMocks.uploadByLease).not.toHaveBeenCalled()
    expect(wrapper.get('.upload-queue li').attributes('data-status')).toBe('queued')
    wrapper.unmount()
  })

  it('keeps an authorized raw upload alive across binding change and unmount without leasing the next file', async () => {
    const uploadStarted = deferred()
    const finishUpload = deferred<{ ok: boolean }>()
    let signal: AbortSignal | undefined
    apiMocks.uploadByLease.mockImplementationOnce(async (_lease, _file, options) => {
      signal = options.signal
      uploadStarted.resolve()
      return finishUpload.promise
    })
    const wrapper = await mountView()
    await addFiles(wrapper, ['authorized.txt', 'pending.txt'])

    await button(wrapper, '开始上传').trigger('click')
    await uploadStarted.promise
    bindingMocks.state.value = 'binding-b'
    wrapper.unmount()

    expect(signal?.aborted).toBe(false)
    finishUpload.resolve({ ok: true })
    await flushPromises()

    expect(apiMocks.createUploadLease).toHaveBeenCalledTimes(1)
    expect(apiMocks.uploadByLease).toHaveBeenCalledTimes(1)
    expect(signal?.aborted).toBe(false)
  })

  it('dispatches auth expiry only for a real upload-session-expired event after the current lease completes', async () => {
    const uploadStarted = deferred()
    const finishUpload = deferred<{ ok: boolean }>()
    apiMocks.uploadByLease.mockImplementationOnce(async () => {
      uploadStarted.resolve()
      return finishUpload.promise
    })
    const dispatch = vi.spyOn(window, 'dispatchEvent')
    const wrapper = await mountView()
    await addFiles(wrapper, ['idle-expired.txt'])

    await button(wrapper, '开始上传').trigger('click')
    await uploadStarted.promise
    window.dispatchEvent(new CustomEvent('ft:upload-session-expired'))
    await wrapper.vm.$nextTick()

    finishUpload.resolve({ ok: true })
    await flushPromises()

    expect(authExpiredCalls(dispatch)).toHaveLength(1)
    expect(wrapper.text()).toContain('登录状态已过期，请重新登录后查看文件')
    wrapper.unmount()
  })
})
