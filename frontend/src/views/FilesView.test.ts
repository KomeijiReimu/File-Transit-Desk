import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setCurrentSessionBinding } from '@/authEpoch'
import { takeStagedFiles } from '@/services/transferIntake'

const viewMocks = vi.hoisted(() => ({
  route: { name: 'files', query: {} as Record<string, string> },
  push: vi.fn(),
  dirs: vi.fn(),
  listFiles: vi.fn(),
  createDownloadLease: vi.fn(),
  createToken: vi.fn(),
  shareOrigins: vi.fn(),
  authState: undefined as { admin: boolean; user: { authenticated: boolean } } | undefined,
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
      listFiles: viewMocks.listFiles,
      createDownloadLease: viewMocks.createDownloadLease,
      createToken: viewMocks.createToken,
      shareOrigins: viewMocks.shareOrigins,
    },
  }
})

vi.mock('@/auth', async () => {
  const { computed, reactive } = await vi.importActual<typeof import('vue')>('vue')
  const state = reactive({ admin: false, user: { authenticated: true } })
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

async function mountView() {
  const wrapper = mount(FilesView, {
    global: { stubs: { RouterLink: RouterLinkStub } },
  })
  await flushPromises()
  return wrapper
}

describe('FilesView file actions', () => {
  afterEach(() => setCurrentSessionBinding(undefined))

  beforeEach(() => {
    setCurrentSessionBinding('first')
    viewMocks.route.name = 'files'
    viewMocks.route.query = {}
    viewMocks.push.mockReset().mockImplementation(({ name, query }) => {
      if (name === 'files') viewMocks.route.query = query
    })
    viewMocks.authState!.admin = false
    viewMocks.authState!.user = { authenticated: true }
    viewMocks.shareOrigins.mockReset().mockResolvedValue([{ origin: 'https://desk.test', label: '测试地址' }])
    viewMocks.createToken.mockReset().mockResolvedValue({ token: 'token-one' })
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
    expect(wrapper.findAll('tbody input')).toHaveLength(2)
    await wrapper.get('input[type=search]').setValue('TXT')
    await sort.setValue('nameAsc')
    expect(names()).toEqual(['a2.TXT', 'a10.txt'])
    await sort.setValue('sizeAsc')
    expect(names()).toEqual(['a10.txt', 'a2.TXT'])
    await sort.setValue('timeAsc')
    expect(names()).toEqual(['a2.TXT', 'a10.txt'])
    await wrapper.get('thead input').setValue(true)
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
    await wrapper.get('button.file-name').trigger('click')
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
    await wrapper.get('thead input').setValue(true)
    await wrapper.findAll('.file-selection button')[1].trigger('click')
    await flushPromises()
    await wrapper.get('form select').setValue('https://desk.test')
    await wrapper.get('form').trigger('submit')
    await wrapper.get('form').trigger('submit')
    await wrapper.get('tbody button').trigger('click')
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
    viewMocks.createToken.mockResolvedValueOnce({ url: '/t/first' }).mockRejectedValueOnce(new Error()).mockResolvedValueOnce({ token: 'second' })
    const wrapper = await mountView()
    await wrapper.get('thead input').setValue(true)
    await wrapper.findAll('.file-selection button')[1].trigger('click')
    await flushPromises()
    await wrapper.get('form select').setValue('https://desk.test')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('input[readonly]').element).toHaveProperty('value', 'https://desk.test/share/first')
    expect(wrapper.get('.file-share-panel [role=alert]').text()).toContain('创建失败')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(viewMocks.createToken.mock.calls.map(([payload]) => payload.path)).toEqual(['project/one', 'project/two', 'project/two'])
    expect(wrapper.findAll('input[readonly]')).toHaveLength(2)
    viewMocks.authState!.admin = false
    await flushPromises()
    expect(wrapper.find('.file-share-panel').exists()).toBe(false)
    wrapper.unmount()
  })
})
