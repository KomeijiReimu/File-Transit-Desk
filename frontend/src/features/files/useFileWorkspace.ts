import { onScopeDispose, readonly, shallowRef, watch } from 'vue'
import { api } from '@/api'
import { authState } from '@/auth'
import { currentSessionBinding } from '@/authEpoch'
import type { FileEntry, OfficePreview } from '@/types'
import { joinPath } from '@/utils'
import { loadPreview, previewKind, type PreviewKind } from './preview'
import { useWorkspaceListing, type FileWorkspaceOptions } from './workspace'

export type { FileWorkspaceOptions } from './workspace'
export type FilePreview = { name: string } & (
  | { status: 'loading'; kind: PreviewKind }
  | { status: 'error'; kind: PreviewKind; message: string }
  | { status: 'ready'; kind: 'text'; text: string }
  | { status: 'ready'; kind: 'image'; src: string }
  | { status: 'ready'; kind: 'document'; document: OfficePreview }
  | { status: 'ready'; kind: 'audio' | 'video' }
)

/** 预览仅由用户显式打开。文本只作插值，图片仅绑定 img，音视频使用原生元素 ref。 */
export function useFileWorkspace(options: FileWorkspaceOptions) {
  const listing = useWorkspaceListing(options)
  const preview = shallowRef<FilePreview | null>(null)
  const mediaRef = shallowRef<HTMLMediaElement | null>(null)
  let request: AbortController | undefined
  const selected = shallowRef<FileEntry>()
  let stream = ''
  let disposed = false

  function canPreview(entry: FileEntry) {
    const dir = options.resource.value
    const binding = authState.user?.sessionBinding
    const kind = previewKind(entry)
    return !disposed && authState.authenticated && !!binding && binding === currentSessionBinding()
      && !!dir?.id && dir.canDownload !== false && dir.allowDownload !== false
      && options.canDownload.value === true && kind !== null && (kind !== 'document' || !!dir.resourceVersion)
  }

  function detach(player: HTMLMediaElement | null) {
    if (!player?.hasAttribute('src')) return
    player.pause()
    player.removeAttribute('src')
    player.load()
  }

  function attach(player: HTMLMediaElement | null) {
    if (!player || !stream || !selected.value || !canPreview(selected.value)) return
    player.autoplay = false
    player.preload = 'none'
    player.src = stream
  }

  watch(mediaRef, (player, old) => {
    detach(old)
    attach(player)
  }, { flush: 'sync' })

  function closePreview() {
    request?.abort()
    request = undefined
    selected.value = undefined
    stream = ''
    detach(mediaRef.value)
    const previous = preview.value
    if (previous?.status === 'ready' && previous.kind === 'image') URL.revokeObjectURL(previous.src)
    preview.value = null
  }

  function previewFailed() {
    const previous = preview.value
    if (!previous) return
    closePreview()
    preview.value = { status: 'error', name: previous.name, kind: previous.kind, message: '无法预览此文件，请重新打开或下载后查看。' }
  }

  async function openPreview(entry: FileEntry) {
    closePreview()
    const dir = options.resource.value
    const kind = previewKind(entry)
    if (!dir || !kind || !canPreview(entry) || !options.entries.value.includes(entry)) return
    const binding = currentSessionBinding()
    const controller = new AbortController()
    request = controller
    selected.value = entry
    const current = () => request === controller && binding === currentSessionBinding() && canPreview(entry)
    const name = entry.name
    preview.value = { status: 'loading', name, kind }
    try {
      const path = dir.type === 'file' ? '' : entry.path || joinPath(options.path.value, name)
      if (kind === 'document') {
        if (!dir.resourceVersion) return previewFailed()
        const document = await api.previewDocument(dir.id, path, dir.resourceVersion, controller.signal)
        if (!current()) return
        if (!Array.isArray(document?.pages) || !document.pages.length) return previewFailed()
        preview.value = { status: 'ready', name, kind, document }
        return
      }
      const lease = await api.createDownloadLease(dir.id, path, dir.resourceVersion)
      if (!current()) return
      const content = await loadPreview(kind, lease.url, controller.signal)
      if (!current()) return
      if (content.kind === 'text') {
        preview.value = { status: 'ready', name, kind: 'text', text: content.text }
      } else if (content.kind === 'image') {
        preview.value = { status: 'ready', name, kind: 'image', src: URL.createObjectURL(content.blob) }
      } else {
        stream = content.stream
        preview.value = { status: 'ready', name, kind: content.kind }
        attach(mediaRef.value)
      }
    } catch {
      if (current()) previewFailed()
    }
  }

  watch([
    () => authState.user?.sessionBinding, () => authState.authenticated,
    () => options.resource.value?.id, () => options.resource.value?.resourceVersion,
    () => options.resource.value?.canDownload, () => options.resource.value?.allowDownload,
    options.path, options.canDownload,
  ], closePreview, { flush: 'sync' })
  watch(() => selected.value && (!options.entries.value.includes(selected.value) || !canPreview(selected.value)), (unavailable) => {
    if (unavailable) closePreview()
  }, { flush: 'sync' })
  onScopeDispose(() => {
    disposed = true
    closePreview()
  })

  return { ...listing, canPreview, preview: readonly(preview), openPreview, closePreview, mediaRef, previewFailed }
}
