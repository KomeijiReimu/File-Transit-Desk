import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api'
import * as utils from '@/utils'
import { setCurrentSessionBinding } from '@/authEpoch'
import { takeStagedFiles } from '@/services/transferIntake'

const viewMocks = vi.hoisted(() => ({
  route: { name: 'files', query: {} as Record<string, string> },
  push: vi.fn(),
  dirs: vi.fn(),
  watchDirs: vi.fn(),
  listFiles: vi.fn(),
  createDownloadLease: vi.fn(),
  createToken: vi.fn(),
  shareOrigins: vi.fn(),
  authState: undefined as {
    admin: boolean
    role: string
    user: { authenticated: boolean; sessionBinding: string; authMethod?: string; name?: string; visitorChat?: boolean }
  } | undefined,
}))

vi.mock('@/api', () => {
  class MockApiError extends Error {
    status: number

    constructor(message: string, status: number) {
      super(message)
      this.name = 'ApiError'
      this.status = status
    }
  }

  return {
    ApiError: MockApiError,
    api: {
      dirs: viewMocks.dirs,
      watchDirs: viewMocks.watchDirs,
      listFiles: viewMocks.listFiles,
      createDownloadLease: viewMocks.createDownloadLease,
      createToken: viewMocks.createToken,
      shareOrigins: viewMocks.shareOrigins,
    },
  }
})

vi.mock('@/auth', async () => {
  const { computed, reactive } = await vi.importActual<typeof import('vue')>('vue')
  const state = reactive({ authenticated: true, admin: false, role: 'user', user: { authenticated: true, sessionBinding: 'first' } })
  viewMocks.authState = state
  return { authState: state, isAdmin: computed(() => state.admin) }
})

vi.mock('vue-router', async () => {
  const { reactive } = await import('vue')
  viewMocks.route = reactive(viewMocks.route)
  return {
    useRoute: () => viewMocks.route,
    useRouter: () => ({ push: viewMocks.push }),
  }
})

vi.mock('@/useGsapEntrance', () => ({ useGsapEntrance: () => {} }))

import FilesView from '@/views/FilesView.vue'

const RouterLinkStub = {
  props: ['to'],
  template: '<a href="#"><slot /></a>',
}

async function mountView(attachTo?: HTMLElement) {
  const wrapper = mount(FilesView, {
    attachTo,
    global: { stubs: { RouterLink: RouterLinkStub } },
  })
  await flushPromises()
  return wrapper
}

describe('FilesView file actions', () => {
  afterEach(() => {
    vi.useRealTimers()
    setCurrentSessionBinding(undefined)
    vi.unstubAllGlobals()
    localStorage.removeItem('ft-file-layout')
  })

  beforeEach(() => {
    setCurrentSessionBinding('first')
    viewMocks.route.name = 'files'
    viewMocks.route.query = {}
    viewMocks.push.mockReset().mockImplementation(({ name, query }) => {
      if (name === 'files') viewMocks.route.query = query
    })
    viewMocks.authState!.admin = false
    viewMocks.authState!.role = 'user'
    viewMocks.authState!.user = { authenticated: true, sessionBinding: 'first' }
    viewMocks.shareOrigins.mockReset().mockResolvedValue([{ origin: 'https://desk.test', label: '测试地址' }])
    viewMocks.createToken.mockReset().mockResolvedValue({ token: 'token-one' })
    viewMocks.watchDirs.mockReset().mockResolvedValue({ revision: 'unchanged' })
    viewMocks.dirs.mockReset().mockResolvedValue([{
      id: 'shared',
      name: 'Shared',
      label: '共享文件',
      type: 'directory',
      canDownload: true,
      canUpload: true,
    }])
    viewMocks.listFiles.mockReset().mockResolvedValue({
      entries: [],
      canDownload: true,
      canUpload: true,
      page: 1,
      pageSize: 100,
      hasMore: false,
      totalKnown: true,
      total: 0,
    })
    viewMocks.createDownloadLease.mockReset().mockResolvedValue({ url: '/t/download' })
  })

  it.each([false, true])('downloads a listed file with administrator=%s and gates sharing by role', async (admin) => {
    viewMocks.authState!.admin = admin
    if (admin) viewMocks.dirs.mockResolvedValue([{ id: 'shared', name: 'Shared', type: 'file', canDownload: true, canUpload: false }])
    const longName = `${'季度归档与跨区域同步记录-'.repeat(10)}最终版本.tar.zst`
    viewMocks.listFiles.mockResolvedValue({
      entries: [{
        name: longName,
        path: longName,
        type: 'file',
        size: 8_192,
        modifiedAt: '2026-07-21T10:00:00Z',
        metadataKnown: true,
        downloadable: true,
      }],
      canDownload: true,
      canUpload: false,
      totalKnown: true,
      total: 1,
    })

    const wrapper = await mountView()

    expect(wrapper.text()).toContain(longName)
    const share = wrapper.findAll('button').find((button) => button.text() === '分享')
    expect(Boolean(share)).toBe(admin)
    if (admin) {
      await share!.trigger('click')
      await flushPromises()
      expect(wrapper.get('.file-share-form select').element).toHaveProperty('value', '')
      await wrapper.get('form').trigger('submit')
      expect(viewMocks.createToken).not.toHaveBeenCalled()
      await wrapper.get('.file-share-form select').setValue('https://desk.test')
      await wrapper.get('form').trigger('submit')
      await flushPromises()
      expect(viewMocks.createToken).toHaveBeenCalledWith({ type: 'download', dirId: 'shared', path: '', ttlMinutes: 60, maxUses: 1 })
      expect(wrapper.get('input[readonly]').element).toHaveProperty('value', 'https://desk.test/share/token-one')
    }
    const download = wrapper.findAll('button').find((button) => button.text() === '下载')!
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {})
    await download.trigger('click')
    await flushPromises()
    expect(viewMocks.createDownloadLease).toHaveBeenCalledWith('shared', longName)
    expect(assign).toHaveBeenCalledWith(expect.stringContaining('/t/download'))
    assign.mockRestore()
    wrapper.unmount()
  })

  it('keeps downloads but hides all anonymous links for an account-restricted location', async () => {
    viewMocks.authState!.admin = true
    viewMocks.dirs.mockResolvedValue([{
      id: 'reports', name: '账单', canUpload: true, canDownload: true, accountAccess: { mode: 'selected' },
    }])
    viewMocks.listFiles.mockResolvedValue({ entries: [{ name: '一月', isDir: true }, { name: '二月.txt', size: 1 }] })
    const wrapper = await mountView()
    await wrapper.get('.file-select').trigger('click')
    await wrapper.get('.file-selection input').setValue(true)
    expect(wrapper.findAll('button').map(button => button.text())).not.toContain('分享')
    expect(wrapper.text()).not.toMatch(/收件链接|分享所选/)
    expect(wrapper.get('.file-selection button').text()).toBe('下载所选')
    expect(wrapper.get('[aria-label="下载 二月.txt"]').attributes('disabled')).toBeUndefined()
    expect(wrapper.get('.file-send').text()).toBe('发送文件')
    expect(viewMocks.createToken).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('keeps the local-only notice outside the form before and after creating the selected link', async () => {
    viewMocks.authState!.admin = true
    viewMocks.listFiles.mockResolvedValue({ entries: [{ name: 'note.txt' }] })
    const local = 'http://127.0.0.1:44815'
    const remote = 'https://127.example.com'
    viewMocks.shareOrigins.mockResolvedValue([{ origin: local, label: '当前地址' }, { origin: remote, label: '其他地址' }])
    const wrapper = await mountView()
    await wrapper.findAll('button').find((button) => button.text() === '分享')!.trigger('click')
    await flushPromises()
    const panel = wrapper.get('.file-share-panel')
    const select = panel.get('.file-share-form select')
    const notice = '这个地址只能在本机打开。'
    expect(select.element).toHaveProperty('value', '')
    expect(panel.text()).not.toContain(notice)
    await select.setValue(local)
    expect(panel.get('#share-local-address').text()).toBe(notice)
    expect(panel.get('form').text()).not.toContain(notice)
    await select.setValue(remote)
    expect(panel.text()).not.toContain(notice)
    expect(viewMocks.createToken).not.toHaveBeenCalled()
    await select.setValue(local)
    await panel.get('form').trigger('submit')
    await flushPromises()
    expect(panel.find('form').exists()).toBe(false)
    expect(panel.get('#share-local-address').text()).toBe(notice)
    expect(panel.get('input[readonly]').element).toHaveProperty('value', `${local}/share/token-one`)
    const ids = panel.get('li button').attributes('aria-describedby')?.match(/\S+/g) ?? []
    expect(ids.map(id => panel.get(`#${id}`).text())).toEqual(['note.txt', notice])
    wrapper.unmount()
  })

  it('filters and sorts loaded pages, keeping truncation and permissions visible', async () => {
    viewMocks.listFiles.mockResolvedValueOnce({
      entries: [
        { name: 'a10.txt', size: 2, mtime: '2026-02-01' },
        { name: 'a2.TXT', size: 12, modifiedAt: '2026-01-01' },
        { name: 'locked', downloadable: false }, { name: 'unreadable', metadataKnown: false },
        { name: 'dir', isDir: true }, { name: 'blocked', selectable: false },
      ], page: 1, hasMore: true, truncated: true, scannedEntries: 7,
    }).mockResolvedValueOnce({ entries: [{ name: 'a1.txt', size: 4 }], page: 2, truncated: true, scannedEntries: 7 })
    const wrapper = await mountView()
    const names = () => wrapper.findAll('tbody .file-name').map((node) => node.text())
    const sort = wrapper.get('.file-browser-tools select')
    expect(wrapper.get('.file-browser-scope').text()).toContain('已加载的 6 项')
    await wrapper.get('.file-select').trigger('click')
    expect(wrapper.findAll('tbody input')).toHaveLength(2)
    await wrapper.get('input[type=search]').setValue('TXT')
    await sort.setValue('nameAsc')
    expect(names()).toEqual(['a2.TXT', 'a10.txt'])
    await sort.setValue('sizeAsc')
    expect(names()).toEqual(['a10.txt', 'a2.TXT'])
    await sort.setValue('timeAsc')
    expect(names()).toEqual(['a2.TXT', 'a10.txt'])
    await wrapper.get('.file-selection input').setValue(true)
    expect(wrapper.get('.file-selection').text()).toContain('已选 2 个文件')
    expect(wrapper.text()).not.toContain('分享所选')
    await wrapper.get('input[type=search]').setValue('a1.')
    expect(wrapper.text()).toContain('没有匹配结果')
    await wrapper.get('.load-more-actions button').trigger('click')
    await flushPromises()
    expect(names()).toEqual(['a1.txt'])
    expect(wrapper.get('.listing-notice').text()).toContain('仍有未显示内容')
    expect(wrapper.get('.file-selection').text()).toContain('2 个未显示的文件')
    await wrapper.get('input[type=search]').setValue('')
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    await wrapper.get('.file-selection button').trigger('click')
    await flushPromises()
    expect(viewMocks.createDownloadLease.mock.calls).toEqual([['shared', 'a10.txt'], ['shared', 'a2.TXT']])
    expect(click).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })

  it('restores paged folder scroll and filters for parent and browser history without stale responses', async () => {
    let resolveOld!: (result: unknown) => void
    viewMocks.listFiles.mockImplementation((_dir, path, page) => {
      if (path === 'old') return new Promise((resolve) => { resolveOld = resolve })
      if (path) return { entries: [{ name: `${path}.txt` }] }
      if (page === 1) return { entries: [{ name: 'other' }], page, hasMore: true }
      return { entries: [{ name: 'child', isDir: true }], page }
    })
    const wrapper = await mountView()
    await wrapper.get('.load-more-actions button').trigger('click')
    await flushPromises()
    await wrapper.get('input[type=search]').setValue('chi')
    wrapper.get('.files-table-scroll').element.scrollTop = 226
    await wrapper.get('button[aria-label="打开 child"]').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('child.txt')
    wrapper.get('.files-table-scroll').element.scrollTop = 97
    await wrapper.get('.toolbar-actions button').trigger('click')
    await flushPromises()
    expect(wrapper.get('.files-table-scroll').element.scrollTop).toBe(226)
    expect(wrapper.get('input[type=search]').element).toHaveProperty('value', 'chi')
    viewMocks.route.query = { dirId: 'shared', path: 'old' }
    await flushPromises()
    viewMocks.route.query = { dirId: 'shared', path: 'child' }
    await flushPromises()
    resolveOld({ entries: [{ name: 'stale' }] })
    await flushPromises()
    expect(wrapper.text()).not.toContain('stale')
    expect(wrapper.get('.files-table-scroll').element.scrollTop).toBe(97)
    expect(viewMocks.listFiles.mock.calls.map((args) => args[1])).toEqual(['', '', 'child', '', '', 'old', 'child'])
    wrapper.unmount()
  })

  describe('file selection gestures', () => {
    function point(target: Element, type: string, init: PointerEventInit = {}) {
      const event = new PointerEvent(type, {
        bubbles: true, cancelable: true, pointerType: 'touch', pointerId: 7, button: 0,
        isPrimary: true, clientX: 48, clientY: 80, ...init,
      })
      target.dispatchEvent(event)
      return event
    }

    async function mountFiles() {
      viewMocks.authState!.user.authMethod = 'visitor'
      viewMocks.listFiles.mockResolvedValueOnce({ entries: [
        { name: 'note.txt', size: 12 }, { name: 'data.zip', size: 120 },
        { name: 'private', downloadable: false }, { name: 'child', isDir: true },
      ], canDownload: true, hasMore: true })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      return mountView(document.body)
    }

    it.each(['touch', 'pen'])('selects once on %s hold and preserves ordinary activation after cancelling selection', async (pointerType) => {
      const wrapper = await mountFiles()
      const first = wrapper.get('[aria-label="预览 note.txt"]')
      const other = wrapper.get('[aria-label="查看详情 data.zip"]')
      point(first.element, 'pointerdown', { pointerType })
      point(first.element, 'pointermove', { pointerType, clientX: 52 })
      await vi.advanceTimersByTimeAsync(450)
      expect(wrapper.find('.file-selection').exists()).toBe(false)
      await vi.advanceTimersByTimeAsync(100)
      expect(point(first.element, 'contextmenu', { pointerType }).defaultPrevented).toBe(true)
      point(first.element, 'pointerup', { pointerType })
      point(first.element, 'click', { pointerType, detail: 1 })
      await flushPromises()
      expect(wrapper.get('.file-selection [role=status]').text()).toBe('已选 1 个文件')
      expect(first.attributes('aria-pressed')).toBe('true')
      expect(wrapper.get<HTMLInputElement>('[aria-label="选择 note.txt"]').element.checked).toBe(true)
      expect(other.attributes('aria-pressed')).toBe('false')
      await other.trigger('click')
      expect(wrapper.get('.file-selection').text()).toContain('已选 2 个文件')
      await first.trigger('click')
      expect(first.attributes('aria-pressed')).toBe('false')
      expect(wrapper.find('dialog').exists()).toBe(false)
      expect(viewMocks.createDownloadLease).not.toHaveBeenCalled()
      await wrapper.get('.file-select').trigger('click')
      expect(wrapper.find('.file-selection').exists()).toBe(false)
      expect(first.attributes('aria-pressed')).toBeUndefined()
      point(first.element, 'pointerdown', { pointerType })
      point(first.element, 'pointerup', { pointerType })
      point(first.element, 'click', { pointerType, detail: 1 })
      await flushPromises()
      expect(wrapper.get('dialog h2').text()).toBe('文件预览')
      expect(viewMocks.createDownloadLease).toHaveBeenCalledOnce()
      await wrapper.get('dialog [aria-label="关闭"]').trigger('click')
      await other.trigger('click')
      expect(wrapper.get('dialog h2').text()).toBe('文件详情')
      wrapper.unmount()
    })

    it('never treats a mouse, secondary button, folder, locked item or download button as a selection hold', async () => {
      const wrapper = await mountFiles()
      const first = wrapper.get('[aria-label="预览 note.txt"]').element
      for (const [target, init] of [
        [first, { pointerType: 'mouse' }], [first, { pointerType: 'pen', button: 2 }], [first, { isPrimary: false }],
        [wrapper.get('[aria-label="打开 child"]').element, {}], [wrapper.get('div.file-info').element, {}],
        [wrapper.get('[aria-label="下载 note.txt"]').element, {}],
      ] as const) {
        point(target, 'pointerdown', init)
        await vi.advanceTimersByTimeAsync(600)
        point(target, 'pointerup', init)
        expect(wrapper.find('.file-selection').exists()).toBe(false)
      }
      expect(viewMocks.createDownloadLease).not.toHaveBeenCalled()
      await wrapper.get('.file-select').trigger('click')
      await wrapper.get('.file-info').trigger('click')
      expect(wrapper.get('.file-selection').text()).toContain('已选 1 个文件')
      await wrapper.get('[aria-label="选择 note.txt"]').setValue(false)
      expect(wrapper.get('.file-selection').text()).toContain('已选 0 个文件')
      await wrapper.get('[aria-label="打开 child"]').trigger('click')
      expect(viewMocks.push).toHaveBeenCalledWith({ name: 'files', query: { dirId: 'shared', path: 'child' } })
      wrapper.unmount()
    })

    it.each(['move', 'scroll', 'pointercancel', 'lostpointercapture', 'second-touch', 'blur'])('abandons a pending hold on %s', async (reason) => {
      const wrapper = await mountFiles()
      const first = wrapper.get('.file-info').element
      point(first, 'pointerdown')
      if (reason === 'move') point(first, 'pointermove', { clientY: 95 })
      else if (reason === 'scroll') wrapper.get('.files-table-scroll').element.dispatchEvent(new Event('scroll'))
      else if (reason === 'second-touch') point(first, 'pointerdown', { isPrimary: false, pointerId: 8 })
      else if (reason === 'blur') window.dispatchEvent(new Event('blur'))
      else point(first, reason)
      await vi.advanceTimersByTimeAsync(600)
      point(first, 'pointerup')
      point(first, 'click', { detail: 1 })
      await flushPromises()
      expect(wrapper.find('.file-selection, dialog').exists()).toBe(false)
      expect(viewMocks.createDownloadLease).not.toHaveBeenCalled()
      wrapper.unmount()
    })

    it('suppresses a retargeted release click, but not the next deliberate download', async () => {
      const wrapper = await mountFiles()
      const first = wrapper.get('.file-info').element
      const download = wrapper.get('[aria-label="下载 note.txt"]').element
      const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {})
      point(first, 'pointerdown')
      await vi.advanceTimersByTimeAsync(600)
      point(first, 'pointerup')
      point(download, 'click', { detail: 1 })
      expect(viewMocks.createDownloadLease).not.toHaveBeenCalled()
      point(download, 'pointerdown')
      point(download, 'pointerup')
      point(download, 'click', { detail: 1 })
      await flushPromises()
      expect(viewMocks.createDownloadLease).toHaveBeenCalledOnce()
      expect(assign).toHaveBeenCalledOnce()
      wrapper.unmount()
    })

    it('allows keyboard activation and the next tap when the browser omits the release click', async () => {
      const wrapper = await mountFiles()
      const [first, second] = wrapper.findAll('button.file-info')
      point(first.element, 'pointerdown')
      await vi.advanceTimersByTimeAsync(600)
      point(first.element, 'pointerup')
      await second.trigger('click', { detail: 0 })
      expect(second.attributes('aria-pressed')).toBe('true')
      point(first.element, 'pointerdown')
      point(first.element, 'pointerup')
      point(first.element, 'click', { detail: 1 })
      await flushPromises()
      expect(first.attributes('aria-pressed')).toBe('false')
      expect(viewMocks.createDownloadLease).not.toHaveBeenCalled()
      wrapper.unmount()
    })

    it.each(['folder', 'permission', 'unmount'])('clears the hold timer on %s change', async (reason) => {
      const wrapper = await mountFiles()
      const timers = vi.getTimerCount()
      point(wrapper.get('.file-info').element, 'pointerdown')
      expect(vi.getTimerCount()).toBe(timers + 1)
      if (reason === 'folder') viewMocks.route.query = { dirId: 'shared', path: 'child' }
      else if (reason === 'permission') {
        viewMocks.listFiles.mockResolvedValueOnce({ entries: [], canDownload: false, canUpload: true })
        await wrapper.get('.load-more-actions button').trigger('click')
      } else wrapper.unmount()
      await flushPromises()
      expect(vi.getTimerCount()).toBe(reason === 'unmount' ? 0 : timers)
      if (reason !== 'unmount') {
        expect(wrapper.find('.file-selection').exists()).toBe(false)
        wrapper.unmount()
      }
    })
  })

  it('stages dropped files and creates an inbox for the exact current folder', async () => {
    viewMocks.authState!.admin = true
    viewMocks.dirs.mockResolvedValue([{ id: 'shared', name: 'Shared', type: 'directory', canUpload: true, resourceVersion: 'original' }])
    viewMocks.route.query = { dirId: 'shared', path: '甲/乙' }
    const wrapper = await mountView()
    await wrapper.get('.toolbar-actions button').trigger('click')
    await flushPromises()
    await wrapper.get('form select').setValue('https://desk.test')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(viewMocks.createToken).toHaveBeenCalledWith({ type: 'upload', dirId: 'shared', path: '甲/乙', ttlMinutes: 60, maxUses: 1 })
    const files = [new File(['content'], 'note.txt')]
    await wrapper.get('.files-pane').trigger('drop', { dataTransfer: { files } })
    expect(takeStagedFiles('shared', '甲/乙', 'original')).toEqual(files)
    expect(viewMocks.push).toHaveBeenCalledWith({ name: 'upload', query: { dir: 'shared', path: '甲/乙' } })
    wrapper.unmount()
  })

  describe('live visitor locations', () => {
    const inbox = { id: 'drop', name: '收件箱', canUpload: true, canDownload: false, resourceVersion: 'original' }
    const outgoing = { id: 'out', name: '行程.txt', type: 'file', canDownload: true }
    let visibility: DocumentVisibilityState

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      visibility = 'visible'
      vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
      viewMocks.authState!.user.authMethod = 'visitor'
      viewMocks.dirs.mockResolvedValue([inbox])
      viewMocks.listFiles.mockResolvedValue({ entries: [], canUpload: true, canDownload: false })
    })

    function changeVisibility(state: DocumentVisibilityState) {
      visibility = state
      document.dispatchEvent(new Event('visibilitychange'))
    }

    it('waits for the initial listing, then discovers a new file on the idle inbox without remounting or routing', async () => {
      let finishList!: (result: unknown) => void
      viewMocks.listFiles.mockReturnValueOnce(new Promise(resolve => { finishList = resolve }))
      viewMocks.watchDirs.mockResolvedValueOnce({ revision: 'rev/1', dirs: [{ ...inbox }] })
        .mockResolvedValueOnce({ revision: 'rev/2' })
        .mockResolvedValueOnce({ revision: 'rev/3', dirs: [outgoing, inbox] })
      const wrapper = await mountView(document.body)
      try {
        await vi.advanceTimersByTimeAsync(10_000)
        expect(viewMocks.dirs).toHaveBeenCalledOnce()
        expect(viewMocks.watchDirs).not.toHaveBeenCalled()
        finishList({ entries: [], canUpload: true, canDownload: false })
        await flushPromises()
        const send = wrapper.get<HTMLButtonElement>('.file-send').element
        const input = wrapper.get('input[type=file]').element
        send.focus()
        await vi.advanceTimersByTimeAsync(4999)
        expect(viewMocks.watchDirs).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(5001)
        expect(viewMocks.watchDirs.mock.calls.map(([revision]) => revision)).toEqual(['', 'rev/1'])
        expect(wrapper.text()).toContain('只能发送文件，无法查看这里的内容。')
        await vi.advanceTimersByTimeAsync(5000)
        expect(viewMocks.watchDirs).toHaveBeenLastCalledWith('rev/2', expect.any(AbortSignal))
        expect(wrapper.get('[aria-label="打开 行程.txt"]').text()).toContain(outgoing.name)
        expect(wrapper.find('[aria-label="返回上级"], [aria-label="打开 收件箱"]').exists()).toBe(false)
        expect(wrapper.get('.file-destination h2').text()).toBe(inbox.name)
        expect(wrapper.get('.file-send').element).toBe(send)
        expect(wrapper.get('input[type=file]').element).toBe(input)
        expect(document.activeElement).toBe(send)
        expect(viewMocks.dirs).toHaveBeenCalledOnce()
        expect(viewMocks.listFiles).toHaveBeenCalledOnce()
        expect(viewMocks.push).not.toHaveBeenCalled()
        expect(viewMocks.createDownloadLease).not.toHaveBeenCalled()
        viewMocks.listFiles.mockResolvedValueOnce({ entries: [{ name: outgoing.name, size: 2 }], canDownload: true })
        await wrapper.get('[aria-label="打开 行程.txt"]').trigger('click')
        await flushPromises()
        expect(wrapper.get('[aria-label="下载 行程.txt"]').attributes('disabled')).toBeUndefined()
        expect(wrapper.find('.file-send').exists()).toBe(false)
      } finally {
        wrapper.unmount()
      }
    })

    it('preserves the current listing, search, selection, scroll and focus when another position appears', async () => {
      const photos = { id: 'photos', name: '相册', canDownload: true }
      viewMocks.dirs.mockResolvedValue([photos])
      viewMocks.listFiles.mockResolvedValue({ entries: [{ name: 'pic.png', size: 10 }], canDownload: true })
      viewMocks.watchDirs.mockResolvedValueOnce({ revision: '1', dirs: [{ ...photos }] })
        .mockResolvedValueOnce({ revision: '2', dirs: [outgoing, { ...photos }] })
      const wrapper = await mountView(document.body)
      try {
        await wrapper.get('.file-select').trigger('click')
        await wrapper.get('[aria-label="选择 pic.png"]').setValue(true)
        const search = wrapper.get<HTMLInputElement>('input[type=search]')
        await search.setValue('pic')
        search.element.focus()
        const table = wrapper.get('.files-table-scroll').element
        table.scrollTop = 155
        await vi.advanceTimersByTimeAsync(10_000)
        expect(viewMocks.listFiles).toHaveBeenCalledOnce()
        expect(wrapper.get('input[type=search]').element).toBe(document.activeElement)
        expect(search.element.value).toBe('pic')
        expect(wrapper.get('.files-table-scroll').element.scrollTop).toBe(155)
        expect(wrapper.get('.file-selection').text()).toContain('已选 1 个文件')
        expect(viewMocks.push).not.toHaveBeenCalled()
        await wrapper.get('[aria-label="返回上级"]').trigger('click')
        await flushPromises()
        expect(wrapper.get('.file-rows').text()).toContain(outgoing.name)
      } finally {
        wrapper.unmount()
      }
    })

    it('serializes manual, timed and online checks and resumes after an interrupted response', async () => {
      let fail!: (reason: Error) => void
      viewMocks.watchDirs.mockResolvedValueOnce({ revision: 'first' })
        .mockReturnValueOnce(new Promise((_, reject) => { fail = reject }))
        .mockResolvedValueOnce({ revision: 'new', dirs: [inbox, outgoing] })
      const wrapper = await mountView()
      const refresh = wrapper.get('[aria-label="刷新共享位置"]')
      await refresh.trigger('click')
      await flushPromises()
      await vi.advanceTimersByTimeAsync(5000)
      await refresh.trigger('click')
      window.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(20_000)
      expect(viewMocks.watchDirs).toHaveBeenCalledTimes(2)
      fail(new Error('offline'))
      await flushPromises()
      expect(wrapper.find('[role=alert]').exists()).toBe(false)
      expect(wrapper.get('.file-send').text()).toBe('发送文件')
      window.dispatchEvent(new Event('online'))
      await flushPromises()
      expect(viewMocks.watchDirs.mock.calls.map(([revision]) => revision)).toEqual(['', 'first', 'first'])
      expect(wrapper.text()).toContain(outgoing.name)
      wrapper.unmount()
    })

    it.each(['hidden', 'binding', 'account', 'unmount'])('aborts and ignores late snapshots on %s', async reason => {
      let finish!: (result: unknown) => void
      viewMocks.watchDirs.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      const wrapper = await mountView()
      await vi.advanceTimersByTimeAsync(5000)
      const signal = viewMocks.watchDirs.mock.calls[0][1] as AbortSignal
      if (reason === 'hidden') changeVisibility('hidden')
      else if (reason === 'binding') viewMocks.authState!.user.sessionBinding = 'other'
      else if (reason === 'account') viewMocks.authState!.user.authMethod = 'account'
      else wrapper.unmount()
      expect(signal.aborted).toBe(true)
      finish({ revision: 'late', dirs: [outgoing] })
      await vi.advanceTimersByTimeAsync(20_000)
      expect(viewMocks.watchDirs).toHaveBeenCalledOnce()
      if (reason !== 'unmount') {
        expect(wrapper.text()).not.toContain(outgoing.name)
        if (reason === 'hidden') {
          changeVisibility('visible')
          expect(viewMocks.watchDirs).toHaveBeenCalledTimes(2)
          expect(viewMocks.watchDirs.mock.calls[1][0]).toBe('')
        }
        wrapper.unmount()
      }
      expect(vi.getTimerCount()).toBe(0)
    })

    it('clears a replaced resource and waits for an explicit open even if the current URL still matches', async () => {
      viewMocks.route.query = { dirId: outgoing.id }
      viewMocks.dirs.mockResolvedValue([outgoing, inbox])
      viewMocks.listFiles.mockResolvedValueOnce({ entries: [{ name: outgoing.name, size: 2 }], canDownload: true })
        .mockResolvedValueOnce({ entries: [{ name: '新文件.txt', size: 3 }], canDownload: true })
      viewMocks.watchDirs.mockResolvedValueOnce({ revision: 'changed', dirs: [inbox, {
        ...outgoing, name: '新文件.txt', resourceVersion: 'updated',
      }] })
      const wrapper = await mountView()
      await wrapper.get('.file-select').trigger('click')
      await wrapper.get('.file-selection input').setValue(true)
      await vi.advanceTimersByTimeAsync(5000)
      expect(wrapper.text()).not.toContain(outgoing.name)
      expect(wrapper.find('.file-selection, .file-download').exists()).toBe(false)
      expect(viewMocks.push).not.toHaveBeenCalled()
      expect(viewMocks.listFiles).toHaveBeenCalledOnce()
      await wrapper.get('[aria-label="打开 新文件.txt"]').trigger('click')
      await flushPromises()
      expect(wrapper.get('.file-name').text()).toBe('新文件.txt')
      expect(viewMocks.listFiles).toHaveBeenCalledTimes(2)
      wrapper.unmount()
    })

    it.each(['removed', 'replaced'])('does not send a picker result to a %s destination', async reason => {
      const updated = { ...inbox, id: reason === 'removed' ? 'other' : inbox.id, resourceVersion: 'replacement' }
      viewMocks.watchDirs.mockResolvedValueOnce({ revision: 'changed', dirs: [updated, outgoing] })
      const wrapper = await mountView()
      const original = wrapper.get<HTMLInputElement>('input[type=file]')
      vi.spyOn(original.element, 'click').mockImplementation(() => {})
      await wrapper.get('.file-send').trigger('click')
      await vi.advanceTimersByTimeAsync(5000)
      const current = wrapper.get<HTMLInputElement>('input[type=file]')
      expect(current.element).not.toBe(original.element)
      const files = [new File(['private'], 'private.txt')]
      Object.defineProperty(original.element, 'files', { value: files })
      await original.trigger('change')
      expect(viewMocks.push).not.toHaveBeenCalled()
      expect(takeStagedFiles(updated.id, '', updated.resourceVersion)).toEqual([])
      vi.spyOn(current.element, 'click').mockImplementation(() => {})
      await wrapper.get('.file-send').trigger('click')
      Object.defineProperty(current.element, 'files', { value: files })
      await current.trigger('change')
      expect(takeStagedFiles(updated.id, '', updated.resourceVersion)).toEqual(files)
      wrapper.unmount()
    })

    it('does not watch for account sessions or while hidden before the first check', async () => {
      viewMocks.authState!.user.authMethod = 'account'
      const account = await mountView()
      await vi.advanceTimersByTimeAsync(15_000)
      account.unmount()
      viewMocks.authState!.user.authMethod = 'visitor'
      changeVisibility('hidden')
      const wrapper = await mountView()
      await vi.advanceTimersByTimeAsync(15_000)
      expect(viewMocks.watchDirs).not.toHaveBeenCalled()
      changeVisibility('visible')
      expect(viewMocks.watchDirs).toHaveBeenCalledOnce()
      wrapper.unmount()
    })
  })

  it('shows shared items and the real receiver without exposing visitor identity or mixing send targets', async () => {
    const visitor = viewMocks.authState!.user
    visitor.authMethod = 'visitor'
    visitor.name = '访客 03 · 192.0.2.9'
    viewMocks.dirs.mockResolvedValue([
      { id: 'inbox', name: '收件箱', canUpload: true, canDownload: false },
      { id: 'a', name: '行程.txt', type: 'file', canDownload: true },
      { id: 'd', name: '相册', canUpload: true, canDownload: true, resourceVersion: 'revision' },
    ])
    viewMocks.listFiles.mockResolvedValue({ entries: [{ name: 'notes.txt', type: 'file', size: 30 }], canDownload: true })
    viewMocks.createDownloadLease.mockResolvedValue({ url: '/api/files/download-by-lease?lease=example' })
    const text = '<b>行程</b>\n明天出发'
    const fetchFile = vi.fn().mockResolvedValue(new Response(text))
    vi.stubGlobal('fetch', fetchFile)
    const wrapper = await mountView()
    expect(wrapper.text()).not.toContain(visitor.name)
    expect(wrapper.get('.file-destination h2').text()).toBe('收件箱')
    expect(wrapper.get('.workspace-tabs').text()).toContain('共享文件')
    expect(wrapper.get('#files-list-table').text()).not.toContain('收件箱')
    expect(viewMocks.listFiles).not.toHaveBeenCalled()
    await wrapper.get('[aria-label="打开 行程.txt"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('.file-send').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('notes.txt')
    expect(fetchFile).not.toHaveBeenCalled()
    await wrapper.get('input[type=search]').setValue('行程')
    await wrapper.get('[aria-label="预览 行程.txt"]').trigger('click')
    await flushPromises()
    expect(viewMocks.createDownloadLease).toHaveBeenCalledWith('a', '')
    expect(wrapper.get('dialog pre').text()).toBe(text)
    expect(wrapper.find('dialog pre b').exists()).toBe(false)
    await wrapper.get('dialog [aria-label="关闭"]').trigger('click')
    expect(wrapper.find('dialog').exists()).toBe(false)
    await wrapper.get('[aria-label="返回上级"]').trigger('click')
    await flushPromises()
    await wrapper.get('select[aria-label="收件位置"]').setValue('d')
    const input = wrapper.get('input[type=file]')
    const choose = vi.spyOn(input.element as HTMLInputElement, 'click')
    await wrapper.get('.file-send').trigger('click')
    expect(choose).toHaveBeenCalledOnce()
    const files = [new File(['data'], 'photo.jpg')]
    Object.defineProperty(input.element, 'files', { value: files, configurable: true })
    await input.trigger('change')
    expect(takeStagedFiles('d', '', 'revision')).toEqual(files)
    expect(viewMocks.push).toHaveBeenLastCalledWith({ name: 'upload', query: { dir: 'd', path: '' } })
    wrapper.unmount()
  })

  it.each([['audio', 'voice.mp3'], ['video', 'clip.mp4']])('attaches a native %s player and detaches it on close', async (kind, name) => {
    viewMocks.listFiles.mockResolvedValue({ entries: [{ name, type: 'file', size: 80_000_000 }] })
    const url = '/api/files/download-by-lease?lease=media'
    viewMocks.createDownloadLease.mockResolvedValue({ url })
    const fetchFile = vi.fn().mockResolvedValue(new Response('x', {
      status: 206, headers: { 'content-range': 'bytes 0-0/80000000' },
    }))
    vi.stubGlobal('fetch', fetchFile)
    const wrapper = await mountView()
    expect(fetchFile).not.toHaveBeenCalled()
    await wrapper.get(`[aria-label="预览 ${name}"]`).trigger('click')
    await flushPromises()
    const player = wrapper.get(`dialog ${kind}`).element as HTMLMediaElement
    expect(player.controls).toBe(true)
    expect(player.autoplay).toBe(false)
    expect(player.getAttribute('src')).toBe(url)
    await wrapper.get('dialog [aria-label="关闭"]').trigger('click')
    expect(player.hasAttribute('src')).toBe(false)
    wrapper.unmount()
  })

  it('lets an admin inspect a restricted drop box and send to a child, without file actions', async () => {
    viewMocks.authState!.admin = true
    viewMocks.dirs.mockResolvedValue([
      { id: 'drop', name: '收件箱', type: 'directory', allowUpload: true, allowDownload: false,
        resourceVersion: 'v1', accountAccess: { mode: 'selected' } },
      { id: 'public', name: '公开文件', canDownload: true },
    ])
    viewMocks.listFiles.mockImplementation((_dir, path) => ({
      canUpload: true, canDownload: false,
      entries: path ? [{ name: '登记表.txt', size: 12, downloadable: false }] : [
        { name: '报名', type: 'dir', path: '报名', downloadable: false },
        { name: '快捷方式', isDir: true, symlink: true },
        { name: '收据.png', type: 'file', size: 32, downloadable: true },
      ],
    }))
    const wrapper = await mountView()
    await wrapper.get('[aria-label="打开 收件箱"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('.file-target [role=status]').text()).toBe('3 项共享内容')
    expect(wrapper.get('.file-rows').text()).toContain('收据.png')
    expect(wrapper.find('[aria-label="打开 快捷方式"]').exists()).toBe(false)
    expect(wrapper.find('.file-select, .file-download, [aria-label^="预览"], [aria-label^="查看详情"]').exists()).toBe(false)
    expect(wrapper.text()).not.toMatch(/分享|收件链接|只能发送/)
    await wrapper.get('[aria-label="打开 报名"]').trigger('click')
    await flushPromises()
    expect(viewMocks.listFiles).toHaveBeenLastCalledWith('drop', '报名', 1, 100)
    expect(wrapper.get('[aria-current="location"]').text()).toBe('报名')
    expect(wrapper.get('.file-rows').text()).toContain('登记表.txt')
    await wrapper.get('.file-info').trigger('click')
    expect(wrapper.find('dialog, .file-download, .file-select').exists()).toBe(false)
    expect(viewMocks.createDownloadLease).not.toHaveBeenCalled()
    const files = [new File(['data'], '回执.txt')]
    await wrapper.get('.files-pane').trigger('drop', { dataTransfer: { files } })
    expect(takeStagedFiles('drop', '报名', 'v1')).toEqual(files)
    expect(viewMocks.push).toHaveBeenLastCalledWith({ name: 'upload', query: { dir: 'drop', path: '报名' } })
    await wrapper.get('[aria-label="返回上级"]').trigger('click')
    await flushPromises()
    expect(viewMocks.listFiles).toHaveBeenLastCalledWith('drop', '', 1, 100)
    expect(wrapper.get('.file-rows').text()).toContain('收据.png')
    expect(viewMocks.watchDirs).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('retains admin listing and pagination, but loses selection and file actions when downloads are revoked', async () => {
    viewMocks.authState!.admin = true
    viewMocks.listFiles.mockResolvedValueOnce({ entries: [{ name: 'A.txt' }], hasMore: true, canDownload: true })
      .mockResolvedValueOnce({ entries: [{ name: 'B.txt' }], page: 2, canDownload: false, canUpload: false })
    const wrapper = await mountView()
    await wrapper.get('.file-select').trigger('click')
    await wrapper.get('.file-selection input').setValue(true)
    await wrapper.get('.load-more-actions button').trigger('click')
    await flushPromises()
    expect(wrapper.findAll('tbody .file-name').map(node => node.text())).toEqual(['A.txt', 'B.txt'])
    expect(wrapper.get('.file-list-summary').text()).toContain('2 项')
    expect(wrapper.find('.file-selection, .file-select, .file-download, .file-send, .file-inbox-link, tbody button').exists()).toBe(false)
    await wrapper.get('input[type=search]').setValue('B')
    expect(wrapper.get('.file-list-summary').text()).toBe('已加载 2 项，匹配 1 项')
    expect(viewMocks.createDownloadLease).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('forgets the admin subfolder and ignores its late page when the role is downgraded', async () => {
    viewMocks.authState!.admin = true
    viewMocks.route.query = { dirId: 'drop', path: '内部' }
    viewMocks.dirs.mockResolvedValue([{ id: 'drop', name: '收件箱', canUpload: true, canDownload: false }])
    let finish!: (result: unknown) => void
    viewMocks.listFiles.mockResolvedValueOnce({ entries: [{ name: 'A.txt' }], canDownload: false, hasMore: true })
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const wrapper = await mountView()
    expect(viewMocks.listFiles).toHaveBeenCalledWith('drop', '内部', 1, 100)
    await wrapper.get('.load-more-actions button').trigger('click')
    viewMocks.authState!.admin = false
    await flushPromises()
    expect(wrapper.get('.inbox-only .file-send').text()).toBe('发送文件')
    finish({ entries: [{ name: 'B.txt' }], canDownload: true, hasMore: true, truncated: true, totalKnown: true, total: 123 })
    await flushPromises()
    expect(wrapper.text()).not.toMatch(/内部|A\.txt|B\.txt|123|已新增|收件链接/)
    expect(wrapper.find('.file-crumbs, .file-pagination, .file-rows, .workspace-tabs small').exists()).toBe(false)
    const files = [new File(['data'], '回执.txt')]
    await wrapper.get('.files-pane').trigger('drop', { dataTransfer: { files } })
    expect(takeStagedFiles('drop', '')).toEqual(files)
    wrapper.unmount()
  })

  it.each(['visitor', 'account', 'totp'])('hides drop box contents for %s even with a stale path and conflicting metadata', async authMethod => {
    viewMocks.authState!.user.authMethod = authMethod
    viewMocks.dirs.mockResolvedValue([{ id: 'drop', name: '收件箱', allowUpload: true, allowDownload: false }])
    viewMocks.route.query = { dirId: 'drop', path: 'hidden-folder' }
    viewMocks.listFiles.mockResolvedValue({
      entries: [{ name: 'secret.txt', size: 12 }, { name: 'private', isDir: true }],
      canUpload: true, canDownload: true, hasMore: true, truncated: true, total: 123, totalKnown: true,
    })
    const wrapper = await mountView()
    expect(viewMocks.listFiles).toHaveBeenCalledWith('drop', '', 1, 100)
    expect(wrapper.get('.inbox-only .file-send').text()).toBe('发送文件')
    if (authMethod === 'visitor') {
      expect(wrapper.get('nav.workspace-tabs[aria-label="主导航"]').text()).toBe('查看上传')
      expect(wrapper.getComponent(RouterLinkStub).props('to')).toBe('/upload')
    }
    expect(wrapper.text()).not.toMatch(/secret|private|hidden-folder|123|加载更多|共享内容/)
    expect(wrapper.find('#files-list-table, input[type=search], .file-select, .workspace-tabs small').exists()).toBe(false)
    expect(viewMocks.createDownloadLease).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('keeps the visitor navigation, upload and focused chat links mounted across both delayed inbox responses', async () => {
    Object.assign(viewMocks.authState!.user, { authMethod: 'visitor', visitorChat: true })
    let finishDirs!: (result: unknown) => void
    let finishList!: (result: unknown) => void
    viewMocks.dirs.mockReturnValueOnce(new Promise((resolve) => { finishDirs = resolve }))
    viewMocks.listFiles.mockReturnValueOnce(new Promise((resolve) => { finishList = resolve }))
    const wrapper = await mountView(document.body)
    try {
      const nav = wrapper.get('nav.workspace-tabs').element
      const link = (path: string) => wrapper.findAllComponents(RouterLinkStub)
        .find((item) => item.props('to') === path)!.element as HTMLAnchorElement
      const upload = link('/upload')
      const chat = link('/chat')
      chat.focus()
      expect(document.activeElement).toBe(chat)
      expect(nav.textContent).not.toContain('共享文件')
      finishDirs([{ id: 'drop', name: '收件箱', canUpload: true, canDownload: false }])
      await flushPromises()
      expect(viewMocks.listFiles).toHaveBeenCalledOnce()
      expect(link('/chat')).toBe(chat)
      expect(document.activeElement).toBe(chat)
      expect(nav.textContent).not.toContain('共享文件')
      finishList({ entries: [], canUpload: true, canDownload: false })
      await flushPromises()
      expect(wrapper.get('nav.workspace-tabs').element).toBe(nav)
      expect(link('/upload')).toBe(upload)
      expect(link('/chat')).toBe(chat)
      expect(chat.isConnected).toBe(true)
      expect(document.activeElement).toBe(chat)
      expect(nav.textContent?.trim()).toBe('查看上传交流')
      expect(nav.querySelector('small')).toBeNull()
    } finally {
      wrapper.unmount()
    }
  })

  it('keeps navigation focus on list failure and retry, adding the files tab only when browsing is confirmed', async () => {
    const visitor = viewMocks.authState!.user
    visitor.authMethod = 'visitor'
    visitor.visitorChat = true
    let fail!: (error: Error) => void
    let finish!: (result: unknown) => void
    viewMocks.listFiles.mockReturnValueOnce(new Promise((_, reject) => { fail = reject }))
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    const wrapper = await mountView(document.body)
    try {
      const nav = wrapper.get('nav.workspace-tabs')
      const [upload, chat] = nav.findAll<HTMLAnchorElement>('a').map((link) => link.element)
      upload.focus()
      fail(new Error('offline'))
      await flushPromises()
      expect(document.activeElement).toBe(upload)
      const retry = wrapper.findAll('button').find((button) => button.text() === '重新加载列表')!
      await retry.trigger('click')
      expect(viewMocks.listFiles).toHaveBeenCalledTimes(2)
      chat.focus()
      expect(nav.text()).not.toContain('共享文件')
      finish({ canDownload: true, entries: [{ name: 'one.txt' }] })
      await flushPromises()
      expect(nav.get('small').text()).toBe('1')
      const links = nav.findAll('a')
      expect(links.map((link) => link.text())).toEqual(['共享文件1', '上传', '交流'])
      expect(links[1].element).toBe(upload)
      expect(links[2].element).toBe(chat)
      expect(document.activeElement).toBe(chat)
      visitor.visitorChat = false
      await flushPromises()
      expect(chat.isConnected).toBe(false)
      expect(nav.text()).not.toContain('交流')
    } finally {
      wrapper.unmount()
    }
  })

  it('offers chat only with the visitor grant and keeps normal navigation outside the inbox root', async () => {
    const auth = viewMocks.authState!
    auth.user.authMethod = 'visitor'
    auth.user.visitorChat = true
    viewMocks.dirs.mockResolvedValue(['first', 'second'].map((id) => ({ id, name: id, canUpload: true, canDownload: false })))
    const wrapper = await mountView()
    const links = () => wrapper.findAllComponents(RouterLinkStub).map((link) => link.props('to'))
    expect(links()).toEqual(['/upload', '/chat'])
    expect(wrapper.get('.workspace-tabs').text()).toBe('查看上传交流')
    expect(wrapper.find('.workspace-tabs small').exists()).toBe(false)
    auth.role = 'admin'
    await flushPromises()
    expect(links()).toEqual(['/upload'])
    auth.role = 'user'
    auth.user.visitorChat = false
    await flushPromises()
    expect(links()).toEqual(['/upload'])
    viewMocks.route.query = { dirId: 'second' }
    await flushPromises()
    expect(wrapper.get('.workspace-tabs').text()).toContain('共享文件')
    await wrapper.get('[aria-label="返回上级"]').trigger('click')
    await flushPromises()
    expect(links()).toEqual(['/upload'])
    auth.user.authMethod = 'account'
    await flushPromises()
    expect(links()).toEqual(['/files', '/upload', '/chat'])
    wrapper.unmount()
  })

  it('preserves selection across layouts and drops old names and actions when permission changes on append', async () => {
    viewMocks.listFiles.mockResolvedValueOnce({
      entries: [{ name: 'a.txt', size: 6 }], canDownload: true, hasMore: true,
    }).mockResolvedValueOnce({
      entries: [{ name: 'b.txt', size: 6 }], canDownload: false, canUpload: true, page: 2, hasMore: true,
    })
    const wrapper = await mountView()
    await wrapper.get('.file-select').trigger('click')
    await wrapper.get('[aria-label="选择 a.txt"]').setValue(true)
    await wrapper.get('[aria-label="切换到网格视图"]').trigger('click')
    expect(wrapper.get('#files-list-table').attributes('data-layout')).toBe('grid')
    expect(wrapper.get('.file-selection').text()).toContain('已选 1 个文件')
    await wrapper.get('.load-more-actions button').trigger('click')
    await flushPromises()
    expect(wrapper.find('.file-selection, #files-list-table, .load-more-actions').exists()).toBe(false)
    expect(wrapper.text()).not.toMatch(/a\.txt|b\.txt|已新增|已加载/)
    expect(wrapper.get('.inbox-only .file-send').text()).toBe('发送文件')
    wrapper.unmount()
  })

  it.each(['file', 'directory'])('blocks disallowed uploads and downloads for %s resources', async (type) => {
    viewMocks.authState!.admin = true
    viewMocks.dirs.mockResolvedValue([{ id: 'shared', name: 'Private', type, canDownload: false, canUpload: true }])
    viewMocks.listFiles.mockResolvedValue({ entries: [{ name: 'locked' }], canDownload: true, canUpload: type === 'file' })
    const wrapper = await mountView()
    expect(wrapper.find('tbody button').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('收件链接')
    await wrapper.get('.files-pane').trigger('drop', { dataTransfer: { files: [new File([], 'x')] } })
    expect(viewMocks.push).not.toHaveBeenCalled()
    expect(takeStagedFiles('shared', '')).toEqual([])
    wrapper.unmount()
  })

  it('stops a share batch after session replacement and ignores an old download lease', async () => {
    viewMocks.authState!.admin = true
    viewMocks.listFiles.mockResolvedValue({ entries: [{ name: 'one' }, { name: 'two' }] })
    let resolveToken!: (result: unknown) => void
    let resolveLease!: (result: unknown) => void
    viewMocks.createToken.mockImplementation(() => new Promise((resolve) => { resolveToken = resolve }))
    viewMocks.createDownloadLease.mockImplementation(() => new Promise((resolve) => { resolveLease = resolve }))
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {})
    const wrapper = await mountView()
    await wrapper.get('.file-select').trigger('click')
    await wrapper.get('.file-selection input').setValue(true)
    await wrapper.findAll('.file-selection button')[1].trigger('click')
    await flushPromises()
    await wrapper.get('form select').setValue('https://desk.test')
    await wrapper.get('form').trigger('submit')
    await wrapper.get('form').trigger('submit')
    await wrapper.get('button[aria-label="下载 one"]').trigger('click')
    setCurrentSessionBinding('second')
    resolveToken({ token: 'old-token' })
    resolveLease({ url: '/old-lease' })
    await flushPromises()
    expect(viewMocks.createToken).toHaveBeenCalledTimes(1)
    expect(wrapper.find('input[readonly]').exists()).toBe(false)
    expect(assign).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('keeps created links on a partial failure and only retries remaining files', async () => {
    viewMocks.authState!.admin = true
    viewMocks.route.query = { dirId: 'shared', path: 'project' }
    viewMocks.listFiles.mockResolvedValue({ entries: [{ name: 'one' }, { name: 'two' }] })
    viewMocks.createToken.mockResolvedValueOnce({ url: '/t/first' }).mockRejectedValueOnce(new ApiError('分享数量已达上限。', 429)).mockResolvedValueOnce({ token: 'second' })
    const wrapper = await mountView()
    await wrapper.get('.file-select').trigger('click')
    await wrapper.get('.file-selection input').setValue(true)
    await wrapper.findAll('.file-selection button')[1].trigger('click')
    await flushPromises()
    await wrapper.get('form select').setValue('https://desk.test')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('input[readonly]').element).toHaveProperty('value', 'https://desk.test/share/first')
    expect(wrapper.get('.file-share-panel [role=alert]').text()).toBe('分享数量已达上限。')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(viewMocks.createToken.mock.calls.map(([payload]) => payload.path)).toEqual(['project/one', 'project/two', 'project/two'])
    expect(wrapper.findAll('input[readonly]')).toHaveLength(2)
    const copyButtons = wrapper.findAll('.file-share-panel li button')
    expect(copyButtons.map(button => wrapper.get(`#${button.attributes('aria-describedby')}`).text())).toEqual(['one', 'two'])
    viewMocks.authState!.admin = false
    await flushPromises()
    expect(wrapper.find('.file-share-panel').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each([
    { reason: 'interrupted response', failure: new ApiError('请稍后重试。', 0) },
    { reason: 'gateway failure', failure: new ApiError('请稍后重试。', 502) },
    { reason: 'missing plaintext', failure: null },
  ])('pauses a batch after $reason without losing earlier links or silently retrying', async ({ failure }) => {
    viewMocks.authState!.admin = true
    viewMocks.route.query = { dirId: 'shared', path: 'project' }
    viewMocks.listFiles.mockResolvedValue({ entries: [{ name: 'one' }, { name: 'two' }, { name: 'three' }] })
    viewMocks.createToken.mockResolvedValueOnce({ url: 'https://other.test/t/first/download' })
    if (failure) viewMocks.createToken.mockRejectedValueOnce(failure)
    else viewMocks.createToken.mockResolvedValueOnce({ token: ' ', url: '/error.html' })
    viewMocks.createToken.mockResolvedValueOnce({ link: '/share/second' }).mockResolvedValueOnce({ token: 'third' })
    const copy = vi.spyOn(utils, 'copyToClipboard').mockResolvedValue(true)
    const wrapper = await mountView()
    await wrapper.get('.file-select').trigger('click')
    await wrapper.get('.file-selection input').setValue(true)
    await wrapper.findAll('.file-selection button')[1].trigger('click')
    await flushPromises()
    const form = wrapper.get('.file-share-form')
    await form.get('select').setValue('https://desk.test')
    await form.trigger('submit')
    await flushPromises()
    const panel = wrapper.get('.file-share-panel')
    const alert = panel.get('[role=alert]')
    expect(alert.text()).toContain('无法确认「project/two」')
    expect(alert.text()).toContain('重复链接')
    expect(alert.text()).not.toContain('请稍后重试')
    const records = wrapper.findAllComponents(RouterLinkStub).find((link) => link.text() === '查看分享记录')!
    expect(records.props('to')).toEqual({ name: 'tokens' })
    expect(records.attributes('target')).toBe('_blank')
    expect(records.attributes('rel')).toBe('noopener')
    expect(panel.findAll('input[readonly]')).toHaveLength(1)
    await panel.get('li button').trigger('click')
    expect(copy).toHaveBeenCalledWith('https://desk.test/share/first')
    expect(form.get('button[type=submit]').attributes('disabled')).toBeDefined()
    await form.trigger('submit')
    await flushPromises()
    expect(viewMocks.createToken).toHaveBeenCalledTimes(2)
    await alert.get('button').trigger('click')
    expect(viewMocks.createToken).toHaveBeenCalledTimes(2)
    await form.trigger('submit')
    await flushPromises()
    expect(viewMocks.createToken.mock.calls.map(([payload]) => payload.path)).toEqual(['project/one', 'project/two', 'project/two', 'project/three'])
    expect(panel.findAll('input[readonly]')).toHaveLength(3)
    wrapper.unmount()
  })
})
