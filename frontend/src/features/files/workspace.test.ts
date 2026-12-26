import { effectScope, nextTick, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { authState } from '@/auth'
import { setCurrentSessionBinding } from '@/authEpoch'
import type { DirectoryInfo, FileEntry } from '@/types'
import { IMAGE_LIMIT, TEXT_LIMIT, loadPreview, previewKind } from './preview'
import { useFileWorkspace } from './useFileWorkspace'

const lease = vi.hoisted(() => vi.fn())
vi.mock('@/api', () => ({ api: { createDownloadLease: lease } }))
vi.mock('@/auth', async () => {
  const { reactive } = await import('vue')
  return { authState: reactive({ authenticated: true, user: null }) }
})

const fetchPreview = vi.fn<typeof fetch>()
const url = '/api/files/download-by-lease?lease=example'
let scope = effectScope()

function setup(files: FileEntry[] = [{ name: 'notes.txt', size: 5 }]) {
  const resource = ref<DirectoryInfo>({ id: 'shared', name: 'Shared', resourceVersion: 'v1' })
  const entries = ref(files)
  const path = ref('private/folder')
  const canDownload = ref(true)
  const tableScroll = ref(document.createElement('div'))
  const page = ref(2)
  const options = { resource, entries, path, canDownload, tableScroll, page }
  return { ...options, ...scope.run(() => useFileWorkspace(options))! }
}

beforeEach(() => {
  scope = effectScope()
  authState.user = { authenticated: true, sessionBinding: 'first' }
  setCurrentSessionBinding('first')
  lease.mockReset().mockResolvedValue({ url })
  fetchPreview.mockReset()
  vi.stubGlobal('fetch', fetchPreview)
  localStorage.clear()
})

afterEach(() => {
  scope.stop()
  vi.unstubAllGlobals()
  setCurrentSessionBinding(undefined)
  localStorage.clear()
})

describe('file workspace listing', () => {
  it('restores the mobile scroll container after its list is replaced, only for the current session', () => {
    const ws = setup()
    const main = document.createElement('main')
    main.append(ws.tableScroll.value)
    main.scrollTop = 540
    ws.savePosition()
    ws.path.value = 'another'
    const other = ws.restorePosition()
    other.applyScroll()
    expect(main.scrollTop).toBe(0)
    ws.path.value = 'private/folder'
    const saved = ws.restorePosition()
    ws.tableScroll.value = document.createElement('div')
    main.replaceChildren(ws.tableScroll.value)
    saved.applyScroll()
    other.applyScroll()
    expect(main.scrollTop).toBe(540)
    authState.user = { authenticated: true, sessionBinding: 'second' }
    ws.restorePosition().applyScroll()
    saved.applyScroll()
    expect(main.scrollTop).toBe(0)
  })

  it('saves only layout, filters the supplied page and restores its scroll after rendering', async () => {
    const ws = setup([{ name: 'notes.txt' }, { name: 'report' }])
    ws.layout.value = 'grid'
    ws.search.value = 'NOTES'
    await nextTick()
    expect(ws.visibleEntries.value.map((entry) => entry.name)).toEqual(['notes.txt'])
    expect(fetchPreview).not.toHaveBeenCalled()
    expect(lease).not.toHaveBeenCalled()
    ws.tableScroll.value.scrollTop = 412
    ws.savePosition()
    ws.path.value = 'other'
    const other = ws.restorePosition()
    await nextTick()
    expect(ws.search.value).toBe('')
    ws.path.value = 'private/folder'
    const saved = ws.restorePosition()
    await nextTick()
    saved.applyScroll()
    other.applyScroll()
    expect(ws.tableScroll.value.scrollTop).toBe(412)
    expect(saved.page).toBe(2)
    expect(ws.search.value).toBe('NOTES')
    expect(localStorage.length).toBe(1)
    expect(localStorage.getItem('ft-file-layout')).toBe('grid')
    expect(setup().layout.value).toBe('grid')
    ws.resource.value.resourceVersion = 'v2'
    expect(ws.restorePosition().page).toBe(1)
    ws.resource.value.resourceVersion = 'v1'
    authState.user = { authenticated: true, sessionBinding: 'another' }
    expect(ws.restorePosition().page).toBe(1)
  })
})

describe('explicit preview', () => {
  it('rejects active formats, unknown metadata and oversized files before requesting a lease', async () => {
    const ws = setup([
      ...['a.svg', 'a.html', 'a.pdf', 'a.xhtml', 'a.m3u8', 'a.js'].map((name) => ({ name, size: 40 })),
      { name: 'a.txt', size: TEXT_LIMIT + 1 }, { name: 'a.jpg', size: IMAGE_LIMIT + 1 },
      { name: 'a.txt' }, { name: 'a.txt', size: 1, metadataKnown: false },
      { name: 'a.png', size: 1, selectable: false }, { name: 'a.mp4', size: 1, downloadable: false },
      { name: 'a.png', size: 1, symlink: true }, { name: 'a.webm', size: 1, type: 'dir' },
    ])
    for (const entry of ws.entries.value) {
      expect(ws.canPreview(entry)).toBe(false)
      await ws.openPreview(entry)
    }
    await ws.openPreview({ name: 'unlisted.txt', size: 1 })
    expect(lease).not.toHaveBeenCalled()
  })

  it('requires matching subject and download grants, never navigates to text or interpolates it as HTML', async () => {
    const ws = setup()
    const entry = ws.entries.value[0]
    const assign = vi.spyOn(window.location, 'assign')
    ws.canDownload.value = false
    await ws.openPreview(entry)
    ws.canDownload.value = true
    ws.resource.value.allowDownload = false
    await ws.openPreview(entry)
    ws.resource.value.allowDownload = true
    setCurrentSessionBinding('other')
    await ws.openPreview(entry)
    expect(lease).not.toHaveBeenCalled()
    setCurrentSessionBinding('first')
    fetchPreview.mockResolvedValueOnce(new Response('<b>hello</b>'))
    await ws.openPreview(entry)
    expect(lease).toHaveBeenCalledWith('shared', 'private/folder/notes.txt')
    expect(fetchPreview).toHaveBeenCalledWith(url, expect.objectContaining({
      credentials: 'omit', redirect: 'error', cache: 'no-store', headers: { Range: `bytes=0-${TEXT_LIMIT}` },
    }))
    expect(ws.preview.value).toEqual({ name: 'notes.txt', status: 'ready', kind: 'text', text: '<b>hello</b>' })
    expect(assign).not.toHaveBeenCalled()
    entry.downloadable = false
    expect(ws.preview.value).toBeNull()
  })

  it('rejects an ignored Range exceeding the cap, invalid image bytes and non-lease URLs', async () => {
    const signal = new AbortController().signal
    await expect(loadPreview('text', 'https://elsewhere.test/abc', signal)).rejects.toThrow()
    expect(fetchPreview).not.toHaveBeenCalled()
    const cancel = vi.fn()
    fetchPreview.mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(TEXT_LIMIT + 1)) }, cancel,
    })))
    await expect(loadPreview('text', url, signal)).rejects.toThrow()
    expect(cancel).toHaveBeenCalled()
    fetchPreview.mockResolvedValueOnce(new Response('<svg/>', { headers: { 'content-type': 'image/png' } }))
    await expect(loadPreview('image', url, signal)).rejects.toThrow()
    fetchPreview.mockResolvedValueOnce(new Response('active', { headers: { 'content-type': 'text/html' } }))
    await expect(loadPreview('text', url, signal)).rejects.toThrow()
  })

  it('revokes raster object URLs on resource replacement, logout and disposal', async () => {
    const ws = setup([{ name: 'photo.PNG', size: 8 }])
    ws.resource.value.type = 'file'
    const revoke = vi.spyOn(URL, 'revokeObjectURL')
    async function show() {
      fetchPreview.mockResolvedValueOnce(new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])))
      await ws.openPreview(ws.entries.value[0])
      expect(ws.preview.value).toMatchObject({ status: 'ready', kind: 'image', src: expect.stringMatching(/^blob:/) })
    }
    await show()
    expect(lease).toHaveBeenCalledWith('shared', '')
    ws.resource.value.resourceVersion = 'v2'
    expect(ws.preview.value).toBeNull()
    await show()
    authState.user = null
    expect(ws.preview.value).toBeNull()
    authState.user = { authenticated: true, sessionBinding: 'first' }
    await show()
    scope.stop()
    expect(revoke).toHaveBeenCalledTimes(3)
  })

  it('does not commit a superseded lease or fetch after path changes', async () => {
    const ws = setup()
    let finish!: (value: { url: string }) => void
    lease.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const first = ws.openPreview(ws.entries.value[0])
    ws.path.value = 'new'
    finish({ url })
    await first
    expect(fetchPreview).not.toHaveBeenCalled()
    let respond!: (value: Response) => void
    fetchPreview.mockImplementationOnce(() => new Promise((resolve) => { respond = resolve }))
    const second = ws.openPreview(ws.entries.value[0])
    await Promise.resolve()
    ws.closePreview()
    expect(fetchPreview.mock.calls[0][1]?.signal?.aborted).toBe(true)
    respond(new Response('late'))
    await second
    expect(ws.preview.value).toBeNull()
  })

  it.each(['audio', 'video'] as const)('streams %s only when Range works and detaches on close', async (kind) => {
    const ws = setup([{ name: kind === 'video' ? 'movie.mp4' : 'sound.mp3', size: 8_000_000_000 }])
    const entry = ws.entries.value[0]
    expect(previewKind(entry)).toBe(kind)
    fetchPreview.mockResolvedValueOnce(new Response('not partial'))
    await ws.openPreview(entry)
    expect(ws.preview.value?.status).toBe('error')
    const partial = new Response('x', { status: 206, headers: { 'content-range': 'bytes 0-0/8000000000' } })
    const blob = vi.spyOn(partial, 'blob')
    fetchPreview.mockResolvedValueOnce(partial)
    await ws.openPreview(entry)
    expect(fetchPreview).toHaveBeenLastCalledWith(url, expect.objectContaining({ headers: { Range: 'bytes=0-0' } }))
    expect(blob).not.toHaveBeenCalled()
    expect(ws.preview.value).toEqual({ name: entry.name, status: 'ready', kind })
    const player = document.createElement(kind)
    const pause = vi.spyOn(player, 'pause')
    const load = vi.spyOn(player, 'load')
    ws.mediaRef.value = player
    expect(player.preload).toBe('none')
    expect(player.getAttribute('src')).toBe(url)
    ws.closePreview()
    expect(pause).toHaveBeenCalled()
    expect(load).toHaveBeenCalled()
    expect(player.hasAttribute('src')).toBe(false)
  })
})
