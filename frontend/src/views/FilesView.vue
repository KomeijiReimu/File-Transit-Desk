<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ApiError, api } from '@/api'
import { authState, isAdmin } from '@/auth'
import { currentSessionBinding } from '@/authEpoch'
import AppIcon from '@/components/AppIcon.vue'
import EmptyState from '@/components/EmptyState.vue'
import StateBlock from '@/components/StateBlock.vue'
import WorkspaceTabs from '@/components/WorkspaceTabs.vue'
import FileGlyph from '@/features/files/FileGlyph.vue'
import DocumentPreview from '@/features/files/DocumentPreview.vue'
import FileRow from '@/features/files/FileRow.vue'
import FileSheet from '@/features/files/FileSheet.vue'
import FileSharePanel from '@/features/files/FileSharePanel.vue'
import FileToolIcon from '@/features/files/FileToolIcon.vue'
import { filterAndSort, sortLabels } from '@/features/files/listing'
import { previewKind } from '@/features/files/preview'
import type { ThumbnailTarget } from '@/features/files/thumbnail'
import { useFileWorkspace } from '@/features/files/useFileWorkspace'
import '@/features/files/browser.css'
import { stageFiles } from '@/services/transferIntake'
import type { DirectoryInfo, FileEntry } from '@/types'
import { buildTransferUrl, formatBytes, formatDate, joinPath, parentPath } from '@/utils'

const dirs = ref<DirectoryInfo[]>([])
const route = useRoute()
const router = useRouter()
const selectedDirId = ref('')
const currentPath = ref('')
const entries = ref<FileEntry[]>([])
const loading = ref(true)
const refreshing = ref(false)
const checkingLocations = ref(false)
const locationCheckFailed = ref(false)
const chooseLocation = ref(false)
const navigationBlocked = computed(() => loading.value && !refreshing.value)
const loadingMore = ref(false)
const listError = ref('')
const appendError = ref('')
const actionError = ref('')
const downloadingPath = ref('')
const directDownload = shallowRef<{ id: string; resourceVersion: string }>()
const responseCanUpload = ref<boolean | null>(null)
const responseCanDownload = ref<boolean | null>(null)
const selecting = ref(false)
const checked = ref(new Set<string>())
const tableScroll = ref<HTMLElement | null>(null)
const listCard = ref<HTMLElement | null>(null)
const binding = currentSessionBinding()
const fileInput = ref<HTMLInputElement>()
const recipientId = ref('')
let pickerTarget: string | undefined
let dragTarget: string | undefined
const details = ref<FileEntry>()
const dragging = ref(false)
const share = ref<{ type: 'download' | 'upload'; targets: { name: string; path: string }[] } | null>(null)
let locationId = 0
let dirsRequestId = 0
let filesRequestId = 0
let focusSummaryAfterLoad = false
const defaultPageSize = 100
const effectivePageSize = ref(defaultPageSize)
const page = ref(1)
const hasMore = ref(false)
const truncated = ref(false)
const totalKnown = ref(false)
const total = ref<number | null>(null)
const scannedEntries = ref(0)
const failedAppendRequest = ref<{ page: number; pageSize: number } | null>(null)
const liveMessage = ref('')
const listStateRef = ref<HTMLElement | null>(null)
const listSummaryRef = ref<HTMLElement | null>(null)
const appendErrorRef = ref<HTMLElement | null>(null)
const actionErrorRef = ref<HTMLElement | null>(null)
const loadMoreButtonRef = ref<HTMLButtonElement | null>(null)

const selectedDir = computed(() => dirs.value.find((dir) => dir.id === selectedDirId.value))
const visitor = computed(() => authState.user?.authMethod === 'visitor')
const requestedDirId = computed(() => route.query.dirId !== undefined ? route.query.dirId : route.query.dir)
// 访客能直接下载的唯一文件仍留在首页。只有明确打开时才读取文件列表。
const defaultDir = computed(() => {
  const only = dirs.value.length === 1 ? dirs.value[0] : undefined
  return only && visitor.value && !isAdmin.value && canDownloadLocation(only) ? undefined : only
})
const needsReselection = computed(() => !selectedDir.value && (requestedDirId.value !== undefined || chooseLocation.value))
const canShare = computed(() => isAdmin.value && !!selectedDir.value && selectedDir.value.accountAccess?.mode !== 'selected')
const uploadReady = computed(() => {
  const dir = selectedDir.value
  return !!dir && !loading.value && !listError.value && permitsUpload(dir, responseCanUpload.value)
})
const canDownload = computed(() => !!selectedDir.value && permitsDownload(selectedDir.value) && responseCanDownload.value !== false)
// 管理员能核对只收目录的列表；预览、下载、多选仍只看下载权限。
const canBrowse = computed(() => canDownload.value || (!!selectedDir.value && canInspectDirectory(selectedDir.value)))
const folderListing = computed(() => !!selectedDir.value && selectedDir.value.type !== 'file' && canBrowse.value && !listError.value)
const refreshBlocked = computed(() => loading.value || loadingMore.value || checkingLocations.value
  || !!share.value || !!details.value || !!downloadingPath.value || !!directDownload.value)
const {
  layout, search, order, visibleEntries: filteredEntries, savePosition, restorePosition,
  canPreview, preview, openPreview, closePreview, mediaRef, previewFailed,
} = useFileWorkspace({ resource: selectedDir, path: currentPath, entries, canDownload, tableScroll, listCard, page })
const visitorFile = computed(() => selectedDir.value?.type === 'file' && visitor.value)
const visibleEntries = computed(() => {
  if (!visitorFile.value) return filteredEntries.value
  // 单文件可能使用另取的共享名。只按显示名匹配，仍将原条目交给预览和下载接口。
  const term = search.value.trim().toLowerCase()
  return entries.value.filter((entry) => displayName(entry).toLowerCase().includes(term))
})
const selectedFiles = computed(() => entries.value.filter((entry) => checked.value.has(entryPath(entry)) && entryCanDownload(entry)))
const selectableFiles = computed(() => visibleEntries.value.filter(entryCanDownload))
const visibleChecked = computed(() => selectableFiles.value.filter((entry) => checked.value.has(entryPath(entry))).length)
const canSelect = computed(() => entries.value.some(entryCanDownload))
const crumbs = computed(() => [{ name: selectedDir.value?.label || selectedDir.value?.name || '目录', path: '' }, ...currentPath.value.split('/').filter(Boolean).map((part, index, arr) => ({ name: part, path: arr.slice(0, index + 1).join('/') }))])

// 常规首页只收目录是发送目标。旧链接失效时，先让用户明确选择位置，再允许发送。
const recipients = computed(() => dirs.value.filter((dir) => permitsUpload(dir)))
const homeRecipient = computed(() => recipients.value.find((dir) => dir.id === recipientId.value) ?? recipients.value[0])
const recipient = computed(() => {
  if (loading.value || listError.value || needsReselection.value) return
  if (selectedDir.value) return uploadReady.value ? selectedDir.value : undefined
  return homeRecipient.value
})
const targetKey = computed(() => {
  const dir = recipient.value
  return dir && JSON.stringify([dir.id, dir.resourceVersion, dir.root, dir.name, dir.label, currentPath.value])
})
const locations = computed(() => dirs.value.filter((dir) => isAdmin.value || permitsDownload(dir)
  || (needsReselection.value && permitsUpload(dir))))
const visibleLocations = computed(() => {
  const rows = locations.value.map((dir) => ({ name: dir.label || dir.name, dir }))
  return (filterAndSort(rows, search.value, order.value) as typeof rows).map((row) => row.dir)
})
const inboxOnly = computed(() => !!recipient.value && (selectedDir.value ? !canBrowse.value : !locations.value.length))
const hasParent = computed(() => !!selectedDir.value && (!!currentPath.value || !defaultDir.value))
// 访客根页确认能浏览之前，只提供始终可用的入口，不预先显示选中的“共享文件”。
const actionsOnly = computed(() => visitor.value && !hasParent.value
  && (loading.value || !!listError.value || inboxOnly.value))
const displayedCount = computed(() => selectedDir.value ? entries.value.length : locations.value.length)
const itemCount = computed(() => {
  if (loading.value || listError.value || inboxOnly.value || (selectedDir.value && !canBrowse.value)) return
  if (!selectedDir.value) return locations.value.length
  if (totalKnown.value && total.value !== null) return total.value
  if (!hasMore.value && !truncated.value) return entries.value.length
})
const targetName = computed(() => {
  const dir = selectedDir.value || recipient.value
  return dir ? joinPath(dir.label || dir.name, currentPath.value) : '共享位置'
})
const targetCaption = computed(() => {
  if (loading.value) return '正在读取…'
  if (listError.value) return '读取失败'
  if (needsReselection.value) return locations.value.length ? '原共享位置已不可用，请重新选择。' : '原共享位置已不可用。'
  if (inboxOnly.value) return '只能发送文件，无法查看这里的内容。'
  if (!selectedDir.value && recipient.value) return '收件位置'
  if (itemCount.value === undefined) return canBrowse.value ? `已加载 ${entries.value.length} 项` : '暂不可访问'
  return `${itemCount.value} 项共享内容`
})
const changeLayoutLabel = computed(() => layout.value === 'list' ? '切换到网格视图' : '切换到列表视图')
const listingSummary = computed(() => {
  if (search.value.trim()) return `已加载 ${entries.value.length} 项，匹配 ${visibleEntries.value.length} 项`
  if (totalKnown.value && total.value !== null) return entries.value.length === total.value ? `${total.value} 项` : `已显示 ${entries.value.length} / ${total.value} 项`
  return `已显示 ${entries.value.length} 项`
})
const truncationMessage = computed(() => {
  const scanned = scannedEntries.value
  if (scanned > 0) return `当前列表仅覆盖已扫描的 ${scanned} 项，文件夹仍有未显示内容。`
  return '当前列表未覆盖整个文件夹，仍有内容未显示。'
})
const showLoadMoreFooter = computed(() => hasMore.value || loadingMore.value || !!appendError.value || page.value > 1)

function entryPath(entry: FileEntry) {
  return entry.path || joinPath(currentPath.value, entry.name)
}

function toggleVisible() {
  const select = visibleChecked.value !== selectableFiles.value.length
  for (const entry of selectableFiles.value) {
    if (select) checked.value.add(entryPath(entry))
    else checked.value.delete(entryPath(entry))
  }
}

function toggleSelection() {
  selecting.value = !selecting.value
  checked.value.clear()
}

// 只在文件主体上跟踪一次触摸。保留原生滚动，长按与滚动都不应再触发松手时的点击。
let press: AbortController | undefined
let suppressTap = false

function cancelPress() {
  if (!press) return
  suppressTap = true
  press.abort()
  press = undefined
}

function startPress(entry: FileEntry, event: PointerEvent) {
  if (!event.isPrimary || event.button !== 0 || (event.pointerType !== 'touch' && event.pointerType !== 'pen')) return
  if (selecting.value || !entryCanDownload(entry)) return
  const { pointerId, clientX, clientY } = event
  const controller = new AbortController()
  press = controller
  const options = { capture: true, signal: controller.signal }
  const timer = window.setTimeout(() => {
    cancelPress()
    if (binding !== currentSessionBinding() || loading.value || !selectableFiles.value.includes(entry)) return
    selecting.value = true
    checked.value.add(entryPath(entry))
  }, 500)
  controller.signal.addEventListener('abort', () => window.clearTimeout(timer), { once: true })

  window.addEventListener('pointermove', (move) => {
    if (move.pointerId === pointerId && Math.hypot(move.clientX - clientX, move.clientY - clientY) > 10) cancelPress()
  }, options)
  window.addEventListener('pointerup', (up) => {
    if (up.pointerId !== pointerId) return
    controller.abort()
    press = undefined
  }, options)
  window.addEventListener('pointerdown', cancelPress, options)
  window.addEventListener('pointercancel', cancelPress, options)
  window.addEventListener('lostpointercapture', cancelPress, options)
  window.addEventListener('scroll', cancelPress, options)
  window.addEventListener('blur', cancelPress, { signal: controller.signal })
  document.addEventListener('visibilitychange', cancelPress, options)
}

function guardTap(event: MouseEvent) {
  // 多选栏出现后行可能已经移位，兼容点击也可能落在另一行的下载按钮上。
  if (!suppressTap || (event.detail === 0 && !(event as PointerEvent).pointerType)) return
  suppressTap = false
  event.preventDefault()
  event.stopPropagation()
}

function guardContextMenu(event: MouseEvent) {
  const type = (event as PointerEvent).pointerType
  if (press || (suppressTap && (type === 'touch' || type === 'pen'))) event.preventDefault()
}

function inspectEntry(entry: FileEntry) {
  if (entryIsSafeDir(entry)) return openDir(entry)
  if (binding !== currentSessionBinding() || loading.value || !entryCanDownload(entry)) return
  if (selecting.value) {
    const path = entryPath(entry)
    if (!checked.value.delete(path)) checked.value.add(path)
    return
  }
  details.value = entry
  if (canPreview(entry)) void openPreview(entry)
}

function closeDetails() {
  closePreview()
  details.value = undefined
}

function onMediaError(event: Event) {
  // 已关闭的播放器可能在取消加载后才报错，不应影响下一次预览。
  if (event.currentTarget === mediaRef.value) previewFailed()
}

function downloadFromDetails() {
  const entry = details.value
  closeDetails()
  if (entry) void startDownload([entry])
}

function shareDownloads(files: FileEntry[]) {
  if (binding !== currentSessionBinding() || !canShare.value || share.value || !files.length || !files.every(entryCanDownload)) return
  share.value = {
    type: 'download',
    targets: files.map((entry) => ({ name: entry.name, path: selectedDir.value?.type === 'file' ? '' : entryPath(entry) })),
  }
}

function shareInbox(entry?: FileEntry) {
  if (binding !== currentSessionBinding() || !canShare.value || share.value || !uploadReady.value || (entry && !entryIsSafeDir(entry))) return
  const path = entry ? entryPath(entry) : currentPath.value
  const name = joinPath(selectedDir.value?.label || selectedDir.value?.name || '', path)
  share.value = { type: 'upload', targets: [{ name, path }] }
}

function dragOver(event: DragEvent) {
  const data = event.dataTransfer
  if (!data?.types.includes('Files')) return
  event.preventDefault()
  dragTarget ??= targetKey.value
  dragging.value = !!recipient.value && dragTarget === targetKey.value
  data.dropEffect = dragging.value ? 'copy' : 'none'
}

function dragLeave(event: DragEvent) {
  if (event.relatedTarget instanceof Node && (event.currentTarget as HTMLElement).contains(event.relatedTarget)) return
  dragTarget = undefined
  dragging.value = false
}

function dropFiles(event: DragEvent) {
  const destination = dragTarget ?? targetKey.value
  dragTarget = undefined
  dragging.value = false
  const data = event.dataTransfer
  if (!data || !recipient.value || binding !== currentSessionBinding()) return
  if (Array.from(data.items ?? []).some((item) => item.webkitGetAsEntry?.()?.isDirectory)) {
    actionError.value = '请直接拖入文件，不要拖入文件夹。'
    return
  }
  sendFiles(Array.from(data.files), destination)
}

function openPicker() {
  if (checkingLocations.value) return
  pickerTarget = targetKey.value
  fileInput.value?.click()
}

function chooseFiles(event: Event) {
  const input = event.target as HTMLInputElement
  if (input === fileInput.value) {
    sendFiles(Array.from(input.files ?? []), pickerTarget)
    pickerTarget = undefined
  }
  input.value = ''
}

function sendFiles(files: File[], destination: string | undefined) {
  const target = recipient.value
  if (!target || checkingLocations.value || !files.length || !sameSession()) return
  if (destination !== targetKey.value) {
    actionError.value = '收件位置已变，请确认位置后重新选择文件。'
    return
  }
  const dir = target.id
  const path = currentPath.value
  stageFiles(files, dir, path, target.resourceVersion)
  void router.push({ name: 'upload', query: { dir, path } })
}

function entryIsDir(entry: FileEntry) {
  return entry.isDir || entry.type === 'dir' || entry.type === 'directory'
}

function entryIsSafeDir(entry: FileEntry) {
  const directoryType = entry.type === 'dir' || entry.type === 'directory' || (!entry.type && entry.isDir === true)
  return canBrowse.value && selectedDir.value?.type !== 'file' && directoryType && entry.metadataKnown !== false && entry.symlink !== true && entry.selectable !== false
}

function entryIsKnownFile(entry: FileEntry) {
  if (entry.type === 'file' || entry.type === 'symlink') return true
  if (entry.type === 'unknown' || entry.type === 'other') return false
  return !entry.type && !entryIsDir(entry)
}

function entryCanDownload(entry: FileEntry) {
  return canDownload.value && entryIsKnownFile(entry) && entry.metadataKnown !== false && entry.downloadable !== false && entry.selectable !== false
}

function thumbnailTarget(entry: FileEntry): ThumbnailTarget | undefined {
  const dir = selectedDir.value
  if (!dir?.resourceVersion || !dir.id || layout.value !== 'grid' || route.name !== 'files' || !sameSession()
    || !entryCanDownload(entry) || previewKind(entry) !== 'image' || !/\.(jpe?g|png|gif)$/i.test(entry.name)) return
  const { id: dirId, resourceVersion } = dir
  const path = dir.type === 'file' ? '' : entryPath(entry)
  const location = locationId
  return {
    dirId, resourceVersion, path,
    current: () => !disposed && location === locationId && route.name === 'files' && layout.value === 'grid' && sameSession()
      && selectedDir.value?.id === dirId && selectedDir.value.resourceVersion === resourceVersion
      && path === (selectedDir.value.type === 'file' ? '' : entryPath(entry))
      && entryCanDownload(entry) && visibleEntries.value.includes(entry),
  }
}

function entryAction(entry: FileEntry) {
  if (entryIsSafeDir(entry)) return `打开 ${entry.name}`
  if (entryCanDownload(entry)) return `${canPreview(entry) ? '预览' : '查看详情'} ${displayName(entry)}`
}

function displayName(entry: FileEntry) {
  const dir = selectedDir.value
  return visitorFile.value && dir ? dir.label || dir.name : entry.name
}

function entryCaption(entry: FileEntry) {
  if (entryIsSafeDir(entry)) return '文件夹'
  if (!entryCanDownload(entry)) return entryUnavailableReason(entry)
  return entry.size == null ? '文件' : formatBytes(entry.size)
}

function entryUnavailableReason(entry: FileEntry) {
  if (entry.metadataKnown === false) return '无法读取文件信息'
  if (entry.type === 'unknown' || entry.type === 'other') return '类型无法识别'
  if (entryIsDir(entry)) {
    if (entry.symlink) return '符号链接不可进入'
    if (entry.selectable === false) return '当前目录不可进入'
    if (entryIsSafeDir(entry)) return ''
    return '目录不可用'
  }
  if (!canDownload.value) return entry.size == null ? '不可下载' : `${formatBytes(entry.size)} · 不可下载`
  if (entry.downloadable === false || entry.selectable === false) return '当前文件不可下载'
  return '没有可用操作'
}

function resetPagination() {
  page.value = 1
  hasMore.value = false
  truncated.value = false
  totalKnown.value = false
  total.value = null
  scannedEntries.value = 0
  effectivePageSize.value = defaultPageSize
  failedAppendRequest.value = null
  loadingMore.value = false
}

function hideListing() {
  entries.value = []
  currentPath.value = ''
  liveMessage.value = ''
  appendError.value = actionError.value = ''
  resetPagination()
}

function appendUniqueByPath(current: FileEntry[], incoming: FileEntry[]) {
  const seen = new Set(current.map(entryPath))
  const merged = [...current]
  incoming.forEach((entry) => {
    if (seen.has(entryPath(entry))) return
    seen.add(entryPath(entry))
    merged.push(entry)
  })
  return merged
}

function focusAfterLoad(target: HTMLElement | null, options?: FocusOptions) {
  // 用户可能在请求期间已经切到导航，异步结果不应再把焦点拉回列表。
  if (!document.activeElement?.closest('.workspace-tabs, .mobile-tabs')) target?.focus(options)
}

function sameSession() {
  return !!binding && binding === currentSessionBinding() && authState.authenticated && authState.user?.sessionBinding === binding
}

function sameLocation(previous: DirectoryInfo, next: DirectoryInfo) {
  return next.id === previous.id && next.resourceVersion === previous.resourceVersion && next.type === previous.type
    && next.root === previous.root && permitsDownload(next) === permitsDownload(previous)
    && permitsUpload(next) === permitsUpload(previous)
}

// 只合并共享位置。首次通知可能仍是已显示的列表，不重新读取或定位文件。
function syncDirectories(incoming: DirectoryInfo[]) {
  const previous = new Map(dirs.value.map(dir => [dir.id, dir]))
  const next = incoming.map(dir => {
    const old = previous.get(dir.id)
    return old && JSON.stringify(old) === JSON.stringify(dir) ? old : dir
  })
  if (next.length === dirs.value.length && next.every((dir, i) => dir === dirs.value[i])) return

  const current = selectedDir.value
  const destination = recipient.value
  if (!hasParent.value && destination && next.some(dir => dir.id === destination.id && permitsUpload(dir))) {
    recipientId.value = destination.id
  }
  if (current) {
    const updated = next.find(dir => dir.id === current.id)
    const unavailable = !updated || !sameLocation(current, updated)
    const autoInbox = inboxOnly.value && !currentPath.value && requestedDirId.value === undefined
    // 原位置失效时清除其内容和待执行操作，不自动进入其他位置。
    if (unavailable || (autoInbox && next.length > 1)) {
      changeLocation('', '')
      search.value = ''
    }
  }
  dirs.value = next
}

let revision = ''
let watchTimer: number | undefined
let watchRequest: AbortController | undefined
let disposed = false
const watchReady = computed(() => visitor.value && authState.role === 'user' && authState.authenticated && authState.user?.sessionBinding === binding
  && route.name === 'files' && !loading.value && !loadingMore.value && !listError.value)

function canSync() {
  return !disposed && watchReady.value && sameSession() && !document.hidden && document.visibilityState === 'visible'
}

function stopSync() {
  window.clearTimeout(watchTimer)
  watchRequest?.abort()
  watchRequest = undefined
}

function scheduleSync() {
  window.clearTimeout(watchTimer)
  if (canSync() && !watchRequest) watchTimer = window.setTimeout(refreshDirectories, 5000)
}

async function refreshDirectories(manual = false) {
  if (!canSync() || watchRequest) return
  window.clearTimeout(watchTimer)
  const controller = new AbortController()
  watchRequest = controller
  try {
    const result = await api.watchDirs(revision, controller.signal)
    if (controller.signal.aborted || !canSync()) return
    if (result.dirs) syncDirectories(result.dirs)
    revision = result.revision
    if (manual) liveMessage.value = '已刷新共享位置。'
  } catch {
    // 断线时保留当前页面，下次仍从最后成功的版本重试。
    if (manual && !controller.signal.aborted && canSync()) liveMessage.value = '刷新失败，请稍后重试。'
  } finally {
    if (watchRequest === controller) {
      watchRequest = undefined
      scheduleSync()
    }
  }
}

function resumeSync() {
  if (canSync()) void refreshDirectories()
  else stopSync()
}

async function loadDirs() {
  const requestId = ++dirsRequestId
  const shouldRestoreFocus = Boolean(listError.value)
  loading.value = true
  listError.value = ''
  appendError.value = ''
  actionError.value = ''
  try {
    const result = await api.dirs()
    if (requestId !== dirsRequestId || binding !== currentSessionBinding()) return
    revision = ''
    dirs.value = result
    loading.value = false
    await restoreLocation()
    if (!selectedDirId.value && shouldRestoreFocus) {
      await nextTick()
      focusAfterLoad(listSummaryRef.value)
    }
  } catch (err) {
    if (requestId !== dirsRequestId || binding !== currentSessionBinding()) return
    loading.value = false
    listError.value = err instanceof ApiError ? err.message : '目录加载失败。'
    await nextTick()
    focusAfterLoad(listStateRef.value)
  }
}

function rememberLocation() {
  if (!loading.value && !listError.value && binding === currentSessionBinding()) savePosition()
}

function changeLocation(dirId: string, path: string) {
  locationId++
  filesRequestId++
  refreshing.value = false
  checkingLocations.value = false
  locationCheckFailed.value = false
  chooseLocation.value = false
  selectedDirId.value = dirId
  currentPath.value = path
  closeDetails()
  checked.value.clear()
  selecting.value = false
  share.value = null
  dragging.value = false
  downloadingPath.value = ''
  directDownload.value = undefined
  entries.value = []
  liveMessage.value = ''
  listError.value = appendError.value = actionError.value = ''
  responseCanUpload.value = responseCanDownload.value = null
  resetPagination()
  loading.value = false
}

// 前进、后退、面包屑和共享位置都走同一次读取。
async function restoreLocation() {
  if (route.name !== 'files' || !dirs.value.length || binding !== currentSessionBinding()) return
  // 明确指定的位置不存在时，不能把旧路径接到另一个目录或默认收件箱。
  const requested = requestedDirId.value
  const dir = requested === undefined ? defaultDir.value : dirs.value.find(item => item.id === requested)
  const browsable = dir && (dir === selectedDir.value ? canBrowse.value : permitsDownload(dir) || canInspectDirectory(dir))
  const path = browsable && dir.type !== 'file' && typeof route.query.path === 'string' ? route.query.path : ''
  if (!needsReselection.value && selectedDirId.value === (dir?.id ?? '') && currentPath.value === path) return
  rememberLocation()
  changeLocation(dir?.id ?? '', path)
  const id = locationId
  const saved = restorePosition()
  if (dir) {
    focusSummaryAfterLoad = id > 1
    await loadFiles()
  }
  // 旧位置可能在第二页之后，先恢复列表高度，再定位到原滚动位置。
  while (id === locationId && hasMore.value && page.value < saved.page && !appendError.value) {
    const previousPage = page.value
    await loadFiles(previousPage + 1, true)
    if (page.value <= previousPage) break
  }
  await nextTick()
  if (id !== locationId || listError.value || appendError.value || binding !== currentSessionBinding()) return
  saved.applyScroll()
}

function beginListRefresh() {
  cancelPress()
  pickerTarget = undefined
  changeLocation(selectedDirId.value, currentPath.value)
  // 刷新不锁住已有的上级路径。离开时 changeLocation 会作废本次读取。
  refreshing.value = true
}

// 账号仅在手动刷新根页时核对授权。位置表等待期间保持可搜索、可打开，不覆盖用户后续导航。
async function refreshAccountLocations() {
  if (visitor.value || currentPath.value || refreshBlocked.value || disposed || route.name !== 'files' || !sameSession()) return
  const selected = selectedDir.value
  const previous = selected ?? (needsReselection.value ? undefined : homeRecipient.value)
  if (selected) {
    rememberLocation()
    beginListRefresh()
    loading.value = true
  } else {
    pickerTarget = undefined
  }
  const id = locationId
  const request = ++dirsRequestId
  const current = () => id === locationId && request === dirsRequestId && !disposed && !visitor.value
    && route.name === 'files' && sameSession()
  checkingLocations.value = true
  try {
    const next = await api.dirs()
    if (!current()) return
    const retained = previous && next.some(dir => sameLocation(previous, dir))
    locationCheckFailed.value = false
    listError.value = ''
    checkingLocations.value = false
    if (selected && retained && (next.length === 1 || requestedDirId.value !== undefined)) {
      dirs.value = next
      void loadFiles()
      return
    }
    if (selected) {
      // 自动进入的目录和位置表使用同一个 /files 地址，不能靠重复导航退出。
      changeLocation('', '')
      restorePosition()
    }
    if (previous && !retained) chooseLocation.value = true
    if (previous && retained && permitsUpload(previous)) recipientId.value = previous.id
    dirs.value = next
    liveMessage.value = '已刷新共享位置。'
  } catch (err) {
    if (!current()) return
    checkingLocations.value = refreshing.value = loading.value = false
    locationCheckFailed.value = true
    listError.value = err instanceof ApiError ? err.message : '共享位置刷新失败，请重试。'
  }
}

function refreshFiles() {
  if (!folderListing.value || refreshBlocked.value || disposed || route.name !== 'files' || !sameSession()) return
  if (!visitor.value && !currentPath.value) return void refreshAccountLocations()
  beginListRefresh()
  focusSummaryAfterLoad = true
  void loadFiles()
}

async function loadFiles(nextPage = 1, append = false, pageSizeOverride?: number) {
  if (!selectedDirId.value || disposed || route.name !== 'files' || !sameSession()) return
  if (append && (!hasMore.value || loading.value || loadingMore.value)) return
  const requestId = ++filesRequestId
  const current = () => requestId === filesRequestId && !disposed && route.name === 'files' && sameSession()
  const targetDirId = selectedDirId.value
  const targetPath = currentPath.value
  const requestPageSize = pageSizeOverride ?? (append ? effectivePageSize.value : defaultPageSize)
  const previousCount = entries.value.length
  const shouldFocusSummary = !append && focusSummaryAfterLoad
  const activeElement = document.activeElement
  const appendTriggeredFromControls = append && (
    activeElement === loadMoreButtonRef.value
    || Boolean(appendErrorRef.value && activeElement instanceof Node && appendErrorRef.value.contains(activeElement))
  )
  if (!append) focusSummaryAfterLoad = false
  if (append) loadingMore.value = true
  else {
    loading.value = true
    entries.value = []
    resetPagination()
    listError.value = ''
    actionError.value = ''
  }
  appendError.value = ''
  let focusTarget: 'summary' | 'load-more' | 'list-error' | 'append-error' | null = null
  try {
    const result = await api.listFiles(targetDirId, targetPath, nextPage, requestPageSize)
    if (!current()) return
    if (typeof result.canUpload === 'boolean') responseCanUpload.value = result.canUpload
    if (typeof result.canDownload === 'boolean') responseCanDownload.value = result.canDownload
    if (!canBrowse.value) {
      hideListing()
      return
    }
    const nextEntries = result.entries || result.files || []
    entries.value = append ? appendUniqueByPath(entries.value, nextEntries) : nextEntries
    page.value = result.page ?? nextPage
    effectivePageSize.value = typeof result.pageSize === 'number' && result.pageSize > 0 ? result.pageSize : requestPageSize
    hasMore.value = result.hasMore === true
    truncated.value = result.truncated === true || (append && truncated.value)
    totalKnown.value = result.totalKnown === true
    total.value = typeof result.total === 'number' ? result.total : null
    scannedEntries.value = result.scannedEntries ?? entries.value.length
    failedAppendRequest.value = null
    if (append) {
      const addedCount = Math.max(0, entries.value.length - previousCount)
      liveMessage.value = `已新增 ${addedCount} 项，${listingSummary.value}。${hasMore.value ? '' : truncated.value ? '文件夹仍有未显示内容。' : '已全部加载。'}`
      if (appendTriggeredFromControls) focusTarget = hasMore.value ? 'load-more' : 'summary'
    } else if (shouldFocusSummary) {
      focusTarget = 'summary'
    }
  } catch (err) {
    if (!current()) return
    if (append) {
      failedAppendRequest.value = { page: nextPage, pageSize: requestPageSize }
      appendError.value = err instanceof ApiError ? err.message : '后续文件加载失败。'
      focusTarget = 'append-error'
    } else {
      entries.value = []
      responseCanUpload.value = null
      responseCanDownload.value = null
      listError.value = err instanceof ApiError ? err.message : '文件列表加载失败。'
      focusTarget = 'list-error'
    }
  } finally {
    if (current()) {
      refreshing.value = false
      if (append) loadingMore.value = false
      else loading.value = false
      await nextTick()
      if (!current()) return
      if (focusTarget === 'summary') focusAfterLoad(listSummaryRef.value, { preventScroll: true })
      else if (focusTarget === 'load-more') focusAfterLoad(loadMoreButtonRef.value)
      else if (focusTarget === 'list-error') focusAfterLoad(listStateRef.value)
      else if (focusTarget === 'append-error') focusAfterLoad(appendErrorRef.value)
    }
  }
}

function openDir(entry: FileEntry) {
  if (loading.value || !entryIsSafeDir(entry)) return
  navigateToPath(entryPath(entry))
}

function navigateToPath(path: string, dirId = selectedDirId.value) {
  if (navigationBlocked.value || (dirId === selectedDirId.value && path === currentPath.value)) return
  // 位置在原址被替换时，刷新不改 URL。用户再次明确打开它时不依赖重复导航。
  if (dirId && !selectedDir.value && route.query.dirId === dirId && !route.query.path && !path) {
    void restoreLocation()
    return
  }
  void router.push({ name: 'files', query: dirId ? { dirId, ...(path ? { path } : {}) } : {} })
}

function retryListLoad() {
  if (locationCheckFailed.value) return void refreshAccountLocations()
  focusSummaryAfterLoad = true
  if (selectedDirId.value && dirs.value.length) void loadFiles(1, false)
  else void loadDirs()
}

function retryAppend() {
  const failed = failedAppendRequest.value
  if (!failed) return
  void loadFiles(failed.page, true, failed.pageSize)
}

async function dismissActionError() {
  actionError.value = ''
  await nextTick()
  listSummaryRef.value?.focus()
}

function permitsUpload(dir: DirectoryInfo, allowed: boolean | null = null) {
  return dir.type !== 'file' && !dir.readonly && dir.canUpload !== false && dir.allowUpload !== false
    && Boolean(allowed ?? dir.canUpload ?? dir.allowUpload)
}

function permitsDownload(dir: DirectoryInfo) {
  return dir.canDownload !== false && dir.allowDownload !== false
}

function canInspectDirectory(dir: DirectoryInfo) {
  return isAdmin.value && dir.type !== 'file'
}

function resourcePermissionLabel(dir: DirectoryInfo) {
  if (directDownload.value && canDownloadLocation(dir)) {
    return directDownload.value.id === dir.id && directDownload.value.resourceVersion === dir.resourceVersion
      ? '正在准备下载…' : '请稍后下载'
  }
  const upload = permitsUpload(dir)
  const download = permitsDownload(dir)
  if (upload && download) return '可发送和下载'
  if (!download && canInspectDirectory(dir)) return upload ? '可查看列表和发送文件' : '仅可查看列表'
  if (upload) return '仅可发送'
  if (download) return '可下载'
  return '不可上传或下载'
}

function canDownloadLocation(dir: DirectoryInfo) {
  // 访客停留在首页时，其他位置可能被移除，剩下的文件仍然可以直接下载。
  return dir.type === 'file' && !!dir.id && !!dir.resourceVersion && permitsDownload(dir)
}

// 轮询可能重建目录对象或改变排序。只按签票所用的资源和权限判断目标是否仍有效。
function hasDownloadTarget(id: string, resourceVersion: string) {
  return dirs.value.some(dir => dir.id === id && dir.resourceVersion === resourceVersion && canDownloadLocation(dir))
}

// 共享位置中的单个文件与当前收件目标无关，不能借用收件箱的路径或版本。
async function downloadLocation(dir: DirectoryInfo) {
  const { id, resourceVersion } = dir
  if (checkingLocations.value || directDownload.value || !resourceVersion || !canDownloadLocation(dir)) return
  const location = locationId
  const valid = () => !disposed && sameSession() && route.name === 'files' && location === locationId
    && !selectedDirId.value && !currentPath.value && !loading.value && hasDownloadTarget(id, resourceVersion)
  if (!valid()) return
  const request = { id, resourceVersion }
  directDownload.value = request
  actionError.value = ''
  try {
    const lease = await api.createDownloadLease(id, '', resourceVersion)
    if (directDownload.value === request && valid()) window.location.assign(buildTransferUrl(lease.url))
  } catch (err) {
    if (directDownload.value !== request || !valid()) return
    actionError.value = err instanceof ApiError ? err.message : '下载链接创建失败，请稍后重试。'
    await nextTick()
    if (directDownload.value === request && valid()) actionErrorRef.value?.focus()
  } finally {
    if (directDownload.value === request) directDownload.value = undefined
  }
}

async function startDownload(files: FileEntry[]) {
  const dir = selectedDir.value
  if (loading.value || !dir || downloadingPath.value || !files.length) return
  const id = locationId
  const version = dir.resourceVersion
  const active = () => !disposed && id === locationId && route.name === 'files' && sameSession()
    && selectedDir.value?.id === dir.id && selectedDir.value.resourceVersion === version
  actionError.value = ''
  try {
    for (const entry of files) {
      if (!active() || !entryCanDownload(entry)) return
      const path = entryPath(entry)
      downloadingPath.value = path
      const lease = await api.createDownloadLease(dir.id, path, version)
      if (!active() || !entryCanDownload(entry)) return
      const url = buildTransferUrl(lease.url)
      if (files.length === 1) window.location.assign(url)
      else {
        const link = document.createElement('a')
        link.href = url
        link.download = entry.name
        link.click()
      }
      checked.value.delete(path)
    }
  } catch (err) {
    if (!active()) return
    actionError.value = err instanceof ApiError ? err.message : '下载链接创建失败，请稍后重试。'
    await nextTick()
    if (active()) actionErrorRef.value?.focus()
  } finally {
    if (active()) downloadingPath.value = ''
  }
}

watch(() => route.query, restoreLocation)
watch(dirs, () => {
  const pending = directDownload.value
  if (pending && !hasDownloadTarget(pending.id, pending.resourceVersion)) directDownload.value = undefined
}, { flush: 'sync' })
watch([() => route.name, () => authState.authenticated, () => authState.user?.sessionBinding, visitor], () => {
  if (checkingLocations.value || (!visitor.value && refreshing.value && !currentPath.value)) {
    changeLocation('', '')
    dirs.value = []
  }
  directDownload.value = undefined
}, { flush: 'sync' })
watch(watchReady, ready => ready ? scheduleSync() : stopSync(), { flush: 'sync' })
watch(isAdmin, admin => {
  if (admin || !selectedDir.value || canDownload.value) return
  // 降权后旧的子目录、页数和仍在路上的管理员列表都不能带回只收页。
  locationId++
  filesRequestId++
  checkingLocations.value = refreshing.value = false
  loading.value = false
  listError.value = ''
  search.value = ''
  hideListing()
}, { flush: 'sync' })
watch([selectableFiles, selecting, layout, currentPath, selectedDir, () => authState.user?.sessionBinding], cancelPress)
watch([canShare, canDownload, uploadReady], () => {
  cancelPress()
  if (!canDownload.value) {
    checked.value.clear()
    selecting.value = false
    closeDetails()
  }
  if (!canShare.value || !(share.value?.type === 'upload' ? uploadReady.value : canDownload.value)) share.value = null
})
onMounted(() => {
  document.addEventListener('visibilitychange', resumeSync)
  window.addEventListener('online', resumeSync)
  void loadDirs()
})
onBeforeUnmount(() => {
  disposed = true
  document.removeEventListener('visibilitychange', resumeSync)
  window.removeEventListener('online', resumeSync)
  stopSync()
  cancelPress()
  rememberLocation()
  locationId++
  dirsRequestId += 1
  filesRequestId += 1
  loading.value = false
  loadingMore.value = false
})
</script>

<template>
  <section class="files-page" @drop.prevent @dragover.prevent
    @pointerdown.capture="$event.isPrimary && (suppressTap = false)" @click.capture="guardTap" @contextmenu="guardContextMenu">
    <h1 class="visually-hidden">文件</h1>
    <p class="visually-hidden" aria-live="polite">{{ liveMessage }}</p>
    <div class="files-pane" :class="{ 'is-dragging': dragging }" @dragover="dragOver" @dragleave="dragLeave" @drop.prevent="dropFiles">
      <header v-if="dirs.length && !locationCheckFailed" class="file-recipient files-toolbar" :class="{ 'inbox-only': inboxOnly }">
        <button v-if="folderListing" class="file-device file-list-refresh" type="button" title="刷新文件列表" aria-label="刷新文件列表"
          :aria-description="targetName" :disabled="refreshBlocked" :aria-busy="loading" @click="refreshFiles">
          <AppIcon name="refresh" :size="18" /><span>刷新</span>
        </button>
        <button v-else-if="visitor && !hasParent" class="file-device" type="button" title="刷新共享位置" aria-label="刷新共享位置"
          :disabled="!watchReady" @click="refreshDirectories(true)"><AppIcon name="refresh" :size="21" /></button>
        <button v-else-if="!visitor && !hasParent" class="file-device file-list-refresh" type="button" title="刷新共享位置" aria-label="刷新共享位置"
          :disabled="refreshBlocked" :aria-busy="checkingLocations" @click="refreshAccountLocations">
          <AppIcon name="refresh" :size="18" /><span>刷新</span>
        </button>
        <span v-else class="file-device"><AppIcon :name="inboxOnly ? 'inbox' : 'monitor'" :size="25" /></span>
        <div class="file-target">
          <div class="file-destination" :title="targetName">
            <h2>{{ targetName }}</h2>
            <template v-if="!selectedDir && !needsReselection && recipients.length > 1">
              <AppIcon name="chevron-down" :size="18" />
              <select :value="recipient?.id" aria-label="收件位置" :disabled="checkingLocations" @change="recipientId = ($event.target as HTMLSelectElement).value">
                <option v-for="dir in recipients" :key="dir.id" :value="dir.id">{{ dir.label || dir.name }}</option>
              </select>
            </template>
          </div>
          <p ref="listSummaryRef" tabindex="-1" role="status">{{ targetCaption }}</p>
        </div>
        <div v-if="canShare && uploadReady" class="toolbar-actions">
          <button class="file-tool file-inbox-link" type="button" :disabled="!!share" aria-label="收件链接" :aria-description="targetName" title="收件链接" @click="shareInbox()">
            <AppIcon name="link" /><span>收件链接</span>
          </button>
        </div>
        <template v-if="recipient">
          <input :key="targetKey" ref="fileInput" type="file" multiple hidden @change="chooseFiles" />
          <button type="button" class="primary-btn file-send" :disabled="checkingLocations" @click="openPicker"><FileToolIcon name="upload" :size="18" />发送文件</button>
        </template>
      </header>

      <WorkspaceTabs :actions-only="actionsOnly" :count="itemCount" />

      <div v-if="hasParent && !locationCheckFailed" class="file-trail">
        <div class="toolbar-actions">
          <button class="file-tool file-back" type="button" aria-label="返回上级" :disabled="navigationBlocked"
            @click="currentPath ? navigateToPath(parentPath(currentPath)) : navigateToPath('', '')">
            <FileToolIcon name="back" /><span>返回上级</span>
          </button>
        </div>
        <nav v-if="currentPath" :key="currentPath" class="file-crumbs" aria-label="当前位置">
          <button v-for="(crumb, index) in crumbs" :key="crumb.path" type="button" :style="{ '--crumb-order': -index }"
            :aria-current="crumb.path === currentPath ? 'location' : undefined"
            :title="crumb.name" :disabled="navigationBlocked" @click="navigateToPath(crumb.path)">{{ crumb.name }}</button>
        </nav>
      </div>

      <div v-if="loading || listError" ref="listStateRef" class="list-state-anchor" :tabindex="listError ? -1 : undefined">
        <StateBlock :loading="loading || checkingLocations" :error="listError" retry-label="重新加载列表" @retry="retryListLoad" />
      </div>
      <template v-else-if="!dirs.length">
        <EmptyState :title="needsReselection ? '原共享位置已不可用' : '还没有共享内容'" />
        <button v-if="visitor" class="ghost-btn" type="button" @click="refreshDirectories(true)">刷新共享位置</button>
        <button v-else class="ghost-btn" type="button" aria-label="刷新共享位置" :disabled="refreshBlocked" :aria-busy="checkingLocations" @click="refreshAccountLocations">刷新共享位置</button>
      </template>
      <div v-else ref="listCard" class="file-collection" :aria-busy="loadingMore">
        <h3 v-if="!selectedDir && recipient && locations.length" class="file-location-heading">共享内容</h3>
        <div v-if="actionError" ref="actionErrorRef" class="alert error state-error" role="alert" tabindex="-1">
          <span>{{ actionError }}</span>
          <button class="ghost-btn" type="button" @click="dismissActionError">关闭提示</button>
        </div>
        <div v-if="truncated" class="alert info listing-notice" role="status" aria-live="polite">
          {{ truncationMessage }}
        </div>
        <div v-if="displayedCount" class="file-browser-tools">
          <label class="file-search"><FileToolIcon name="search" :size="17" />
            <input v-model="search" type="search" aria-label="搜索名称" placeholder="搜索名称" />
          </label>
          <label class="file-tool file-sort" :class="{ active: order !== 'original' }" :title="sortLabels[order]">
            <FileToolIcon name="sort" />
            <select v-model="order" aria-label="排序方式">
              <template v-for="(label, key) in sortLabels" :key="key">
                <option v-if="selectedDir || key === 'original' || key.startsWith('name')" :value="key">{{ label }}</option>
              </template>
            </select>
          </label>
          <button class="file-tool" type="button" :aria-label="changeLayoutLabel" :title="changeLayoutLabel" @click="layout = layout === 'list' ? 'grid' : 'list'">
            <FileToolIcon :name="layout === 'list' ? 'grid' : 'list'" :size="18" />
          </button>
          <button v-if="canSelect" type="button" class="file-tool file-select" :aria-pressed="selecting"
            :aria-description="selecting ? '退出多选并清除选择' : '也可以用手指或笔长按文件进入多选'" @click="toggleSelection">{{ selecting ? '取消' : '选择' }}</button>
        </div>
        <p v-if="hasMore || truncated" class="file-browser-scope">搜索和排序仅限已加载的 {{ entries.length }} 项</p>
        <div v-if="selecting" class="file-selection">
          <label class="file-check">
            <input type="checkbox" aria-label="全选当前显示的可下载文件" :disabled="!selectableFiles.length"
              :checked="!!selectableFiles.length && visibleChecked === selectableFiles.length"
              :indeterminate="visibleChecked > 0 && visibleChecked < selectableFiles.length" @change="toggleVisible" />全选
          </label>
          <span role="status">已选 {{ selectedFiles.length }} 个文件{{ selectedFiles.length > visibleChecked ? `（含 ${selectedFiles.length - visibleChecked} 个未显示的文件）` : '' }}</span>
          <button class="ghost-btn" type="button" :disabled="!selectedFiles.length || !!downloadingPath" @click="startDownload(selectedFiles)">下载所选</button>
          <button v-if="canShare" class="ghost-btn" type="button" :disabled="!selectedFiles.length || !!share" @click="shareDownloads(selectedFiles)">分享所选</button>
        </div>
        <FileSharePanel v-if="canShare && share" :dir-id="selectedDirId" :type="share.type" :targets="share.targets" @close="share = null" />
        <div v-if="selectedDir ? visibleEntries.length : visibleLocations.length" ref="tableScroll" class="files-table-scroll">
          <table id="files-list-table" class="file-rows" :data-layout="layout" :aria-label="selectedDir ? '文件列表' : '共享位置'">
            <thead class="visually-hidden"><tr><th scope="col">名称与文件信息</th><th scope="col">操作</th></tr></thead>
            <tbody v-if="!selectedDir">
              <FileRow v-for="dir in visibleLocations" :key="dir.id" :name="dir.label || dir.name" :directory="dir.type !== 'file'"
                :action="`打开 ${dir.label || dir.name}`" :caption="resourcePermissionLabel(dir)" :forward="!canDownloadLocation(dir)" @open="navigateToPath('', dir.id)">
                <button v-if="canDownloadLocation(dir)" :key="dir.resourceVersion" type="button" class="file-tool file-download file-location-download"
                  :aria-label="`下载 ${dir.label || dir.name}`" :disabled="!!directDownload || checkingLocations" :aria-busy="directDownload?.id === dir.id"
                  :aria-description="directDownload ? directDownload.id === dir.id ? '正在准备下载…' : '正在准备另一项下载，请稍候。' : undefined" @click="downloadLocation(dir)">
                  <span v-if="directDownload?.id === dir.id" class="loader" aria-hidden="true" />
                  <FileToolIcon v-else name="download" /><span class="file-action-name">下载</span>
                </button>
              </FileRow>
            </tbody>
            <tbody v-else>
              <FileRow v-for="entry in visibleEntries" :key="entryPath(entry)" :name="displayName(entry)" :directory="entryIsDir(entry)"
                :action="entryAction(entry)" :forward="entryIsSafeDir(entry)" :caption="entryCaption(entry)"
                :thumbnail="thumbnailTarget(entry)"
                :selectable="entryCanDownload(entry)" :selecting="selecting" :checked="checked.has(entryPath(entry))"
                :modified="entry.metadataKnown !== false && (entry.modifiedAt || entry.mtime) ? formatDate(entry.modifiedAt || entry.mtime) : undefined"
                @press="startPress(entry, $event)" @open="inspectEntry(entry)">
                <template #choice>
                  <label v-if="selecting && entryCanDownload(entry)" class="file-check">
                    <input v-model="checked" type="checkbox" :value="entryPath(entry)" :aria-label="`选择 ${displayName(entry)}`" />
                  </label>
                </template>
                <button v-if="entryCanDownload(entry)" class="file-tool file-download" type="button" :aria-label="`下载 ${displayName(entry)}`"
                  :disabled="!!downloadingPath" @click="startDownload([entry])">
                  <span v-if="downloadingPath === entryPath(entry)" class="loader" aria-hidden="true" />
                  <FileToolIcon v-else name="download" />
                  <span>{{ downloadingPath === entryPath(entry) ? '准备中…' : '下载' }}</span>
                </button>
                <button v-if="canShare && entryCanDownload(entry)" type="button" class="file-tool" :aria-description="displayName(entry)" :disabled="!!share" @click="shareDownloads([entry])">分享</button>
                <button v-if="canShare && entryIsSafeDir(entry) && uploadReady" type="button" class="file-tool" :aria-description="entry.name" :disabled="!!share" @click="shareInbox(entry)">收件链接</button>
              </FileRow>
            </tbody>
          </table>
        </div>
        <EmptyState v-else-if="search.trim() && displayedCount" title="没有匹配结果" />
        <EmptyState v-else-if="!inboxOnly && selectedDir && !canBrowse" title="此处暂不可访问" />
        <EmptyState v-else-if="!inboxOnly" :title="truncated ? '扫描范围内没有可显示项目' : '暂无共享文件'" />
        <p v-if="selectedDir && canBrowse && (search.trim() || showLoadMoreFooter)" class="file-list-summary" role="status">{{ listingSummary }}</p>
        <div v-if="showLoadMoreFooter" class="file-pagination">
          <div v-if="appendError" ref="appendErrorRef" class="alert error state-error" role="alert" tabindex="-1">
            <span>{{ appendError }}</span>
            <button class="ghost-btn" type="button" :disabled="loadingMore" @click="retryAppend">重试本页</button>
          </div>
          <div v-else class="load-more-actions">
            <button
              ref="loadMoreButtonRef"
              class="ghost-btn"
              type="button"
              aria-controls="files-list-table"
              :disabled="loading || loadingMore || !hasMore"
              @click="loadFiles(page + 1, true)"
            >{{ loadingMore ? '加载中…' : hasMore ? '加载更多' : truncated ? '已显示扫描范围内的项目' : '已全部显示' }}</button>
          </div>
        </div>
        <button v-if="recipient && !inboxOnly" class="file-dropzone" type="button" :disabled="checkingLocations" @click="openPicker">
          <span class="file-device"><FileToolIcon name="upload" /></span>拖入文件，或点击选择
        </button>
      </div>
    </div>
    <FileSheet v-if="details" class="file-preview" :class="{ 'file-document': preview?.status === 'ready' && preview.kind === 'document' }"
      :title="preview ? '文件预览' : '文件详情'" @close="closeDetails">
      <div v-if="preview?.status !== 'ready' || preview.kind !== 'document'" class="file-preview-caption">
        <FileGlyph :name="details.name" />
        <div><strong>{{ displayName(details) }}</strong><small>{{ entryCaption(details) }}
          <template v-if="details.modifiedAt || details.mtime"> · {{ formatDate(details.modifiedAt || details.mtime) }}</template>
        </small></div>
      </div>
      <p v-if="preview?.status === 'loading'" role="status">正在读取文件…</p>
      <p v-else-if="preview?.status === 'error'" role="alert">{{ preview.message }}</p>
      <template v-else-if="preview?.status === 'ready'">
        <pre v-if="preview.kind === 'text'" tabindex="0">{{ preview.text }}</pre>
        <DocumentPreview v-else-if="preview.kind === 'document'" :source="preview.document" :name="displayName(details)" />
        <img v-else-if="preview.kind === 'image'" :src="preview.src" :alt="displayName(details)" @error="previewFailed" />
        <video v-else-if="preview.kind === 'video'" ref="mediaRef" controls playsinline preload="none" @error="onMediaError" />
        <audio v-else ref="mediaRef" controls preload="none" @error="onMediaError" />
      </template>
      <button v-if="entryCanDownload(details)" type="button" class="primary-btn" :disabled="!!downloadingPath" @click="downloadFromDetails">
        <FileToolIcon name="download" />下载文件
      </button>
    </FileSheet>
  </section>
</template>
