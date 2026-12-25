<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ApiError, api } from '@/api'
import { authState, isAdmin } from '@/auth'
import { currentSessionBinding } from '@/authEpoch'
import EmptyState from '@/components/EmptyState.vue'
import StateBlock from '@/components/StateBlock.vue'
import FileSharePanel from '@/features/files/FileSharePanel.vue'
import { filterAndSort, folderHistory, sortLabels, type SortOrder } from '@/features/files/listing'
import '@/features/files/browser.css'
import { stageFiles } from '@/services/transferIntake'
import type { DirectoryInfo, FileEntry } from '@/types'
import { useGsapEntrance } from '@/useGsapEntrance'
import { buildTransferUrl, formatBytes, formatDate, joinPath, parentPath } from '@/utils'

const pageRef = ref<HTMLElement | null>(null)
const dirs = ref<DirectoryInfo[]>([])
const route = useRoute()
const router = useRouter()
const selectedDirId = ref('')
const currentPath = ref('')
const entries = ref<FileEntry[]>([])
const loading = ref(true)
const loadingMore = ref(false)
const listError = ref('')
const appendError = ref('')
const actionError = ref('')
const downloadingPath = ref('')
const responseCanUpload = ref<boolean | null>(null)
const responseCanDownload = ref<boolean | null>(null)
const search = ref('')
const order = ref<SortOrder>('original')
const visibleEntries = computed(() => filterAndSort(entries.value, search.value, order.value))
const checked = ref(new Set<string>())
const selectedFiles = computed(() => entries.value.filter((entry) => checked.value.has(entryPath(entry)) && entryCanDownload(entry)))
const selectableFiles = computed(() => visibleEntries.value.filter(entryCanDownload))
const visibleChecked = computed(() => selectableFiles.value.filter((entry) => checked.value.has(entryPath(entry))).length)
const tableScroll = ref<HTMLElement | null>(null)
const listCard = ref<HTMLElement | null>(null)
const positions = folderHistory(authState.user)
const binding = currentSessionBinding()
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
const resourceBrowserRef = ref<HTMLElement | null>(null)
const appendErrorRef = ref<HTMLElement | null>(null)
const actionErrorRef = ref<HTMLElement | null>(null)
const loadMoreButtonRef = ref<HTMLButtonElement | null>(null)

const selectedDir = computed(() => dirs.value.find((dir) => dir.id === selectedDirId.value))
const uploadReady = computed(() => {
  const dir = selectedDir.value
  return !!dir && !loading.value && !listError.value && permitsUpload(dir, responseCanUpload.value)
})
const canDownload = computed(() => selectedDir.value && selectedDir.value.canDownload !== false && selectedDir.value.allowDownload !== false && responseCanDownload.value !== false)
const crumbs = computed(() => [{ name: selectedDir.value?.name || '目录', path: '' }, ...currentPath.value.split('/').filter(Boolean).map((part, index, arr) => ({ name: part, path: arr.slice(0, index + 1).join('/') }))])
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
const showLoadMoreFooter = computed(() => Boolean(entries.value.length && (hasMore.value || loadingMore.value || appendError.value || page.value > 1)))

useGsapEntrance(pageRef)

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

function shareDownloads(files: FileEntry[]) {
  if (binding !== currentSessionBinding() || !isAdmin.value || share.value || !files.length || !files.every(entryCanDownload)) return
  share.value = {
    type: 'download',
    targets: files.map((entry) => ({ name: entry.name, path: selectedDir.value?.type === 'file' ? '' : entryPath(entry) })),
  }
}

function shareInbox(entry?: FileEntry) {
  if (binding !== currentSessionBinding() || !isAdmin.value || share.value || !uploadReady.value || (entry && !entryIsSafeDir(entry))) return
  const path = entry ? entryPath(entry) : currentPath.value
  const name = joinPath(selectedDir.value?.label || selectedDir.value?.name || '', path)
  share.value = { type: 'upload', targets: [{ name, path }] }
}

function dragOver(event: DragEvent) {
  const data = event.dataTransfer
  if (!data?.types.includes('Files')) return
  event.preventDefault()
  dragging.value = uploadReady.value
  data.dropEffect = dragging.value ? 'copy' : 'none'
}

function dragLeave(event: DragEvent) {
  if (event.relatedTarget instanceof Node && (event.currentTarget as HTMLElement).contains(event.relatedTarget)) return
  dragging.value = false
}

function dropFiles(event: DragEvent) {
  dragging.value = false
  const data = event.dataTransfer
  if (!data || !uploadReady.value || binding !== currentSessionBinding()) return
  if (Array.from(data.items ?? []).some((item) => item.webkitGetAsEntry?.()?.isDirectory)) {
    actionError.value = '请直接拖入文件，不要拖入文件夹。'
    return
  }
  const files = Array.from(data.files)
  if (!files.length) return
  const dir = selectedDirId.value
  const path = currentPath.value
  stageFiles(files, dir, path, selectedDir.value?.resourceVersion)
  void router.push({ name: 'upload', query: { dir, path } })
}

function entryIsDir(entry: FileEntry) {
  return entry.isDir || entry.type === 'dir' || entry.type === 'directory'
}

function entryIsSafeDir(entry: FileEntry) {
  const directoryType = entry.type === 'dir' || entry.type === 'directory' || (!entry.type && entry.isDir === true)
  return selectedDir.value?.type !== 'file' && directoryType && entry.metadataKnown !== false && entry.symlink !== true && entry.selectable !== false
}

function entryIsKnownFile(entry: FileEntry) {
  if (entry.type === 'file' || entry.type === 'symlink') return true
  if (entry.type === 'unknown' || entry.type === 'other') return false
  return !entry.type && !entryIsDir(entry)
}

function entryCanDownload(entry: FileEntry) {
  return canDownload.value && entryIsKnownFile(entry) && entry.metadataKnown !== false && entry.downloadable !== false && entry.selectable !== false
}

function entryVisualKind(entry: FileEntry) {
  if (entry.metadataKnown === false || entry.type === 'unknown' || entry.type === 'other') return 'unknown'
  return entryIsDir(entry) ? 'folder' : 'file'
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
  if (!canDownload.value) return '当前资源禁止下载'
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
    dirs.value = result
    loading.value = false
    await restoreLocation()
    if (!selectedDirId.value && shouldRestoreFocus) {
      await nextTick()
      resourceBrowserRef.value?.focus()
    }
  } catch (err) {
    if (requestId !== dirsRequestId || binding !== currentSessionBinding()) return
    loading.value = false
    listError.value = err instanceof ApiError ? err.message : '目录加载失败。'
    await nextTick()
    listStateRef.value?.focus()
  }
}

function savePosition() {
  if (!selectedDirId.value || loading.value || listError.value) return
  positions.save(selectedDirId.value, currentPath.value, {
    search: search.value, order: order.value, page: page.value,
    tableTop: tableScroll.value?.scrollTop ?? 0,
    cardTop: listCard.value?.scrollTop ?? 0,
    windowTop: window.scrollY,
  })
}

// 路由是路径的唯一来源。前进、后退、面包屑和共享位置都走同一次读取。
async function restoreLocation() {
  if (route.name !== 'files' || !dirs.value.length || binding !== currentSessionBinding()) return
  const dir = dirs.value.find((item) => item.id === (route.query.dirId || route.query.dir))
    ?? (dirs.value.length === 1 ? dirs.value[0] : undefined)
  const path = dir && dir.type !== 'file' && typeof route.query.path === 'string' ? route.query.path : ''
  if (selectedDirId.value === (dir?.id ?? '') && currentPath.value === path) return
  savePosition()
  const id = ++locationId
  filesRequestId++
  selectedDirId.value = dir?.id ?? ''
  currentPath.value = path
  const saved = positions.get(selectedDirId.value, path)
  search.value = saved?.search ?? ''
  order.value = saved?.order ?? 'original'
  checked.value.clear()
  share.value = null
  dragging.value = false
  downloadingPath.value = ''
  entries.value = []
  liveMessage.value = ''
  listError.value = appendError.value = actionError.value = ''
  responseCanUpload.value = responseCanDownload.value = null
  resetPagination()
  loading.value = false
  if (!dir) return
  focusSummaryAfterLoad = id > 1
  await loadFiles()
  // 旧位置可能在第二页之后，先恢复列表高度，再定位到原滚动位置。
  while (saved && id === locationId && hasMore.value && page.value < saved.page && !appendError.value) {
    const previousPage = page.value
    await loadFiles(previousPage + 1, true)
    if (page.value <= previousPage) break
  }
  if (id !== locationId || listError.value || appendError.value || binding !== currentSessionBinding()) return
  if (tableScroll.value) tableScroll.value.scrollTop = saved?.tableTop ?? 0
  if (listCard.value) listCard.value.scrollTop = saved?.cardTop ?? 0
  if (window.scrollY !== (saved?.windowTop ?? 0)) window.scrollTo(0, saved?.windowTop ?? 0)
}

async function loadFiles(nextPage = 1, append = false, pageSizeOverride?: number) {
  if (!selectedDirId.value || binding !== currentSessionBinding()) return
  if (append && (!hasMore.value || loading.value || loadingMore.value)) return
  const requestId = ++filesRequestId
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
    if (requestId !== filesRequestId || binding !== currentSessionBinding()) return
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
    if (typeof result.canUpload === 'boolean') responseCanUpload.value = result.canUpload
    if (typeof result.canDownload === 'boolean') responseCanDownload.value = result.canDownload
    if (append) {
      const addedCount = Math.max(0, entries.value.length - previousCount)
      liveMessage.value = `已新增 ${addedCount} 项，${listingSummary.value}。${hasMore.value ? '' : truncated.value ? '文件夹仍有未显示内容。' : '已全部加载。'}`
      if (appendTriggeredFromControls) focusTarget = hasMore.value ? 'load-more' : 'summary'
    } else if (shouldFocusSummary) {
      focusTarget = 'summary'
    }
  } catch (err) {
    if (requestId !== filesRequestId || binding !== currentSessionBinding()) return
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
    if (requestId === filesRequestId) {
      if (append) loadingMore.value = false
      else loading.value = false
      await nextTick()
      if (requestId !== filesRequestId) return
      if (focusTarget === 'summary') listSummaryRef.value?.focus({ preventScroll: true })
      else if (focusTarget === 'load-more') loadMoreButtonRef.value?.focus()
      else if (focusTarget === 'list-error') listStateRef.value?.focus()
      else if (focusTarget === 'append-error') appendErrorRef.value?.focus()
    }
  }
}

function openDir(entry: FileEntry) {
  if (loading.value || !entryIsSafeDir(entry)) return
  navigateToPath(entryPath(entry))
}

function navigateToPath(path: string, dirId = selectedDirId.value) {
  if (loading.value || (dirId === selectedDirId.value && path === currentPath.value)) return
  void router.push({ name: 'files', query: { dirId, ...(path ? { path } : {}) } })
}

function retryListLoad() {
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

function resourcePermissionLabel(dir: DirectoryInfo) {
  const upload = permitsUpload(dir)
  const download = dir.canDownload !== false && dir.allowDownload !== false
  if (upload && download) return '可上传 · 可下载'
  if (upload) return '可上传'
  if (download) return '可下载'
  return '不可上传或下载'
}

async function startDownload(files: FileEntry[]) {
  if (loading.value || !selectedDirId.value || downloadingPath.value || !files.length) return
  const id = locationId
  const active = () => id === locationId && binding === currentSessionBinding()
  actionError.value = ''
  try {
    for (const entry of files) {
      if (!active() || !entryCanDownload(entry)) return
      const path = entryPath(entry)
      downloadingPath.value = path
      const lease = await api.createDownloadLease(selectedDirId.value, path)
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
watch([isAdmin, canDownload, uploadReady], () => {
  if (!canDownload.value) checked.value.clear()
  if (!isAdmin.value || !(share.value?.type === 'upload' ? uploadReady.value : canDownload.value)) share.value = null
})
watch([search, order], () => {
  if (tableScroll.value) tableScroll.value.scrollTop = 0
})
onMounted(loadDirs)
onBeforeUnmount(() => {
  savePosition()
  locationId++
  dirsRequestId += 1
  filesRequestId += 1
  loading.value = false
  loadingMore.value = false
})
</script>

<template>
  <section ref="pageRef" class="page-stack files-page" @drop.prevent @dragover.prevent>
    <header class="page-header split">
      <h1>文件</h1>
      <RouterLink v-if="uploadReady" class="primary-btn" :to="{ name: 'upload', query: { dirId: selectedDirId, path: currentPath } }">上传文件</RouterLink>
    </header>

    <div v-if="!dirs.length && (loading || listError)" ref="listStateRef" class="list-state-anchor" :tabindex="listError ? -1 : undefined">
      <StateBlock :loading="loading" :error="listError" retry-label="重新加载列表" @retry="retryListLoad" />
    </div>
    <p class="visually-hidden" aria-live="polite">{{ liveMessage }}</p>

    <EmptyState v-if="!loading && !listError && !dirs.length" title="还没有可用目录" />

    <div v-if="dirs.length" class="files-workbench">
    <aside class="files-locations" aria-label="共享位置">
      <h2>共享位置</h2>
    <div ref="resourceBrowserRef" class="resource-browser" :aria-busy="loading" tabindex="-1">
      <button
        v-for="dir in dirs"
        :key="dir.id"
        class="resource-tile"
        type="button"
        :disabled="loading"
        :aria-pressed="dir.id === selectedDirId"
        :data-active="dir.id === selectedDirId"
        :data-type="dir.type === 'file' ? 'file' : 'directory'"
        @click="navigateToPath('', dir.id)"
      >
        <span class="resource-icon" aria-hidden="true"><span /></span>
        <span class="resource-copy">
          <strong>{{ dir.label || dir.name }}</strong>
          <small>{{ resourcePermissionLabel(dir) }}</small>
        </span>
      </button>
    </div>
    </aside>

    <div class="files-pane" :class="{ 'is-dragging': dragging }" @dragover="dragOver" @dragleave="dragLeave" @drop.prevent="dropFiles">
    <div v-if="loading || listError" ref="listStateRef" class="list-state-anchor" :tabindex="listError ? -1 : undefined">
      <StateBlock :loading="loading" :error="listError" retry-label="重新加载列表" @retry="retryListLoad" />
    </div>

    <EmptyState v-if="!loading && dirs.length && !selectedDir" title="请选择共享位置" />

    <template v-if="selectedDir">
      <div class="toolbar files-toolbar">
        <nav class="breadcrumbs" aria-label="面包屑">
          <button v-for="crumb in crumbs" :key="crumb.path" type="button" :aria-current="crumb.path === currentPath ? 'location' : undefined" :title="crumb.name" :disabled="loading" @click="navigateToPath(crumb.path)">
            {{ crumb.name }}
          </button>
        </nav>
        <div class="toolbar-actions">
          <button v-if="isAdmin && uploadReady" class="ghost-btn" type="button" :disabled="!!share" @click="shareInbox()">收件链接</button>
          <button class="ghost-btn" :disabled="loading || !currentPath" @click="navigateToPath(parentPath(currentPath))">返回上级</button>
        </div>
      </div>

      <div v-if="!listError" ref="listCard" class="files-list-card" :aria-busy="loading || loadingMore">
        <div v-if="actionError" ref="actionErrorRef" class="alert error state-error files-action-error" role="alert" tabindex="-1">
          <span>{{ actionError }}</span>
          <button class="ghost-btn" type="button" @click="dismissActionError">关闭提示</button>
        </div>
        <div v-if="truncated" class="alert info listing-notice" role="status" aria-live="polite">
          {{ truncationMessage }}
        </div>
        <div v-if="entries.length" class="file-browser-tools">
          <input v-model="search" type="search" aria-label="按名称搜索" placeholder="搜索文件或文件夹" />
          <select v-model="order" aria-label="排序方式">
            <option v-for="(label, key) in sortLabels" :key="key" :value="key">{{ label }}</option>
          </select>
          <span v-if="hasMore || truncated" class="file-browser-scope">搜索和排序仅限已加载的 {{ entries.length }} 项</span>
        </div>
        <div v-if="selectedFiles.length" class="file-selection">
          <span>已选 {{ selectedFiles.length }} 个文件{{ selectedFiles.length > visibleChecked ? `（含 ${selectedFiles.length - visibleChecked} 个未显示的文件）` : '' }}</span>
          <button class="ghost-btn" type="button" :disabled="!!downloadingPath" @click="startDownload(selectedFiles)">下载所选</button>
          <button v-if="isAdmin" class="ghost-btn" type="button" :disabled="!!share" @click="shareDownloads(selectedFiles)">分享所选</button>
          <button class="ghost-btn" type="button" @click="checked.clear()">取消选择</button>
        </div>
        <FileSharePanel v-if="isAdmin && share" :dir-id="selectedDirId" :type="share.type" :targets="share.targets" @close="share = null" />
        <div v-if="visibleEntries.length" ref="tableScroll" class="files-table-scroll">
          <table id="files-list-table" class="data-table files-table">
            <thead><tr>
              <th scope="col"><span class="file-choice">
                <input v-if="selectableFiles.length" type="checkbox" aria-label="全选当前显示的可下载文件"
                  :checked="visibleChecked === selectableFiles.length" :indeterminate="visibleChecked > 0 && visibleChecked < selectableFiles.length"
                  @change="toggleVisible" />名称
              </span></th>
              <th scope="col">大小</th><th scope="col">修改时间</th><th scope="col">操作</th>
            </tr></thead>
            <tbody>
              <tr v-for="entry in visibleEntries" :key="entryPath(entry)">
                <td data-label="名称">
                  <span class="file-choice">
                  <input v-if="entryCanDownload(entry)" v-model="checked" type="checkbox" :value="entryPath(entry)" :aria-label="`选择 ${entry.name}`" />
                  <button v-if="entryIsSafeDir(entry)" class="link-cell file-name" :disabled="loading" @click="openDir(entry)">
                    <span class="file-type-ico folder" aria-hidden="true" />
                    <span>{{ entry.name }}</span>
                  </button>
                  <span v-else class="file-name">
                    <span class="file-type-ico" :class="entryVisualKind(entry)" aria-hidden="true" />
                    <span>{{ entry.name }}</span>
                  </span>
                  </span>
                </td>
                <td data-label="大小">{{ entry.metadataKnown === false ? '未知' : entryIsDir(entry) ? '目录' : formatBytes(entry.size ?? undefined) }}</td>
                <td data-label="修改时间">{{ entry.metadataKnown === false ? '未知' : formatDate(entry.modifiedAt || entry.mtime) }}</td>
                <td class="files-actions-cell" data-label="操作">
                  <div class="row-actions">
                    <button v-if="entryIsSafeDir(entry)" class="mini-btn" type="button" :disabled="loading" :aria-label="`打开 ${entry.name}`" @click="openDir(entry)">打开</button>
                    <button v-if="entryCanDownload(entry)" class="mini-btn" type="button" :disabled="loading || Boolean(downloadingPath)" @click="startDownload([entry])">
                      {{ downloadingPath === entryPath(entry) ? '准备中…' : '下载' }}
                    </button>
                    <button v-if="isAdmin && entryCanDownload(entry)" type="button" class="mini-btn" :disabled="!!share" @click="shareDownloads([entry])">分享</button>
                    <button v-if="isAdmin && entryIsSafeDir(entry) && uploadReady" type="button" class="mini-btn" :disabled="!!share" @click="shareInbox(entry)">收件链接</button>
                    <span v-if="!entryIsSafeDir(entry) && !entryCanDownload(entry)" class="muted-text">{{ entryUnavailableReason(entry) }}</span>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <EmptyState v-else-if="search.trim() && entries.length" title="已加载的项目中没有匹配结果" />
        <EmptyState v-else-if="!loading && !truncated" title="当前路径为空" />
        <EmptyState v-else-if="!loading && truncated" title="扫描范围内没有可显示项目" />
        <div class="files-status-bar">
          <p ref="listSummaryRef" class="muted-text" role="status" tabindex="-1">{{ loading ? '正在读取当前路径…' : listingSummary }}</p>
        </div>
        <div v-if="showLoadMoreFooter" class="load-more-footer">
          <div v-if="appendError" ref="appendErrorRef" class="alert error state-error" role="alert" tabindex="-1">
            <span>{{ appendError }}</span>
            <button class="ghost-btn" type="button" :disabled="loadingMore" @click="retryAppend">重试本页</button>
          </div>
          <div class="load-more-actions">
            <button
              v-if="!appendError"
              ref="loadMoreButtonRef"
              class="ghost-btn"
              type="button"
              aria-controls="files-list-table"
              :disabled="loading || loadingMore || !hasMore"
              @click="loadFiles(page + 1, true)"
            >{{ loadingMore ? '加载中…' : hasMore ? '加载更多' : truncated ? '已显示扫描范围内的项目' : '已全部显示' }}</button>
          </div>
        </div>
      </div>
    </template>
    </div>
    </div>
  </section>
</template>
