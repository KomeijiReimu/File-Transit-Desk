<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { ApiError, api } from '@/api'
import { authState } from '@/auth'
import AppIcon from '@/components/AppIcon.vue'
import EmptyState from '@/components/EmptyState.vue'
import GlassSelect from '@/components/GlassSelect.vue'
import StateBlock from '@/components/StateBlock.vue'
import { useUploadCancelButton } from '@/composables/useUploadCancelButton'
import { isRetryableUpload } from '@/composables/useUploadQueue'
import { locationChangedMessage, useSessionTransfers } from '@/services/transferSession'
import { takeStagedFiles } from '@/services/transferIntake'
import type { DirectoryInfo, UploadLimits } from '@/types'
import { formatBytes, formatDuration, formatSpeed } from '@/utils'
import { hasInvalidPathCharacters, resourcePathPasteError } from '@/utils/resourcePath'

const route = useRoute()
const dirs = ref<DirectoryInfo[]>([])
const selectedDirId = ref('')
const targetPath = ref('')
const pathPasteRejected = ref(false)
const pathError = computed(() => pathPasteRejected.value ? resourcePathPasteError
  : hasInvalidPathCharacters(targetPath.value) ? '子文件夹路径中不能有换行或无效字符。' : '')
const fileInput = ref<HTMLInputElement | null>(null)
const loading = ref(true)
const dragOver = ref(false)
const error = ref('')
const limits = ref<UploadLimits | null>(null)
let disposed = false

const {
  queue: uploadQueue,
  sessionNotice,
  summary,
  uploading,
  currentUpload,
  busy: uploadBusy,
  batchAction,
  finishedCount,
  totalBytes,
  finishedBytes,
  overallProgress,
  currentSpeed,
  enqueue,
  remove: removeUpload,
  uploadAll: runUploadAll,
  retry: retryUpload,
  recheck,
  cancel: cancelUpload,
} = useSessionTransfers()
const cancelButton = useUploadCancelButton(currentUpload, cancelUpload)

const selectedDir = computed(() => dirs.value.find((dir) => dir.id === selectedDirId.value))
const dirOptions = computed(() => dirs.value.map((dir) => ({
  label: dir.label || dir.name,
  value: dir.id,
})))
const canUpload = computed(() => !!selectedDir.value)
const hasBlockedTarget = computed(() => uploadQueue.value.some(item => item.status === 'blocked'))
const readyToSend = computed(() => uploadQueue.value.every(item => item.status === 'queued'))
const allUploaded = computed(() => finishedCount.value > 0 && finishedCount.value === uploadQueue.value.length)
// 只收位置没有列表可看，返回首页才能看到共享方新添加的文件。
const visitor = computed(() => authState.user?.authMethod === 'visitor')
const uploadOnly = computed(() => selectedDir.value?.canDownload === false || selectedDir.value?.allowDownload === false)
const canViewTarget = computed(() => !!selectedDir.value && (!uploadOnly.value || authState.role === 'admin') && !pathError.value)
// Visitors can deliver only to the root of a drop box. Account uploads still
// support a named subfolder without granting access to a directory listing.
const rootOnly = computed(() => visitor.value && uploadOnly.value)
// 访客的主导航已有首页。仅在能直接查看目标目录时保留页首快捷入口。
const showHeaderLink = computed(() => !visitor.value || canViewTarget.value)
const filesRoute = computed(() => canViewTarget.value
  ? { name: 'files', query: { dirId: selectedDirId.value, path: targetPath.value } }
  : { name: 'files' })

function applyRouteTarget() {
  selectedDirId.value = ''
  targetPath.value = ''
  pathPasteRejected.value = false
  dragOver.value = false
  error.value = ''

  const { dir: legacyDir, dirId } = route.query
  const requested = dirId !== undefined ? dirId : legacyDir
  const dir = typeof requested === 'string' && (legacyDir === undefined || legacyDir === requested) ? requested : ''
  const path = String(route.query.path || '')
  // 仅在没有指定位置、也没有队列上下文时默认首项。旧文件始终保留各自的目标。
  const queue = uploadQueue.value
  const preferred = requested === undefined ? queue[queue.length - 1]?.dirId : dir
  const target = preferred === undefined ? dirs.value[0] : dirs.value.find(entry => entry.id === preferred)
  // 即使目标已失效也要消费暂存文件，不能在用户另选位置后再接收它们。
  const staged = takeStagedFiles(dir, path, target?.resourceVersion)
  if (!target) {
    if (preferred !== undefined) {
      error.value = dirs.value.length ? '原保存位置不可用，文件不会自动发到别处。请重新选择位置和文件。' : '原保存位置不可用，目前没有可上传的共享位置。'
    }
    return
  }
  // 只有本次从文件页带来的、已核对版本的新文件可以取代旧队列的上下文。
  const last = queue.filter(item => item.dirId === target.id).pop()
  const changed = last && (last.resourceVersion !== target.resourceVersion || last.status === 'blocked')
  if (!staged || (!staged.length && changed)) {
    error.value = locationChangedMessage
    return
  }
  selectedDirId.value = target.id
  targetPath.value = requested === undefined ? last?.path ?? '' : path
  if (rootOnly.value && targetPath.value) {
    targetPath.value = ''
    error.value = '这里不能指定子文件夹。请重新选择文件。'
    return
  }
  if (staged.length) addUploadFiles(staged)
}

async function loadDirs() {
  loading.value = true
  error.value = ''
  dirs.value = []
  try {
    const [allDirs, uploadLimits] = await Promise.all([api.dirs(), api.uploadLimits()])
    if (disposed) return
    limits.value = uploadLimits
    // 新旧权限字段任一个明确拒绝时，都不能用另一个字段的允许值覆盖。
    dirs.value = allDirs.filter(dir => dir.id && dir.type !== 'file' && !dir.readonly
      && dir.canUpload !== false && dir.allowUpload !== false && (dir.canUpload === true || dir.allowUpload === true))
    applyRouteTarget()
  } catch (err) {
    error.value = err instanceof ApiError ? err.message : '目录加载失败。'
  } finally {
    loading.value = false
  }
}

function fileExtension(name: string) {
  const index = name.lastIndexOf('.')
  return index > -1 ? name.slice(index).toLowerCase() : ''
}

function validateFiles(files: File[]) {
  const policy = limits.value
  if (!policy) return ''
  for (const file of files) {
    const ext = fileExtension(file.name)
    if (policy.blockedExtensions.includes(ext) || (policy.allowedExtensions.length && !policy.allowedExtensions.includes(ext))) {
      return `不允许上传“${file.name}”这种文件类型。`
    }
    if (file.size > policy.uploadMaxFileBytes) return `“${file.name}” 大小为 ${formatBytes(file.size)}，超过单文件上限 ${formatBytes(policy.uploadMaxFileBytes)}。`
    if (file.size > policy.uploadMaxBytes) return `“${file.name}” 超过单次上传上限 ${formatBytes(policy.uploadMaxBytes)}。`
  }
  return ''
}

function onPathPaste(event: ClipboardEvent) {
  if (!hasInvalidPathCharacters(event.clipboardData?.getData('text/plain') ?? '')) return
  event.preventDefault()
  pathPasteRejected.value = true
}

function addUploadFiles(files: FileList | File[]) {
  const target = selectedDir.value
  if (!target || pathError.value) return
  const list = Array.from(files)
  const validationError = validateFiles(list)
  if (validationError) {
    error.value = validationError
    return
  }
  error.value = ''
  enqueue(list, target.id, targetPath.value, target.label || target.name || target.id, target.resourceVersion)
}

function requestDirectoryChange(value: string | number) {
  const nextDirId = String(value)
  if (nextDirId === selectedDirId.value || uploadBusy.value || !dirs.value.some(dir => dir.id === nextDirId)) return
  selectedDirId.value = nextDirId
  targetPath.value = ''
  pathPasteRejected.value = false
  error.value = ''
}

async function uploadAll() {
  if (uploadBusy.value || loading.value) return
  // 保存位置选择器只控制新文件；已有队列使用各自固定的位置和版本。
  if (selectedDir.value) error.value = ''
  await runUploadAll()
}

function onFileChange(event: Event) {
  const input = event.target as HTMLInputElement
  if (input.files?.length) addUploadFiles(input.files)
  input.value = ''
}

function chooseFiles() {
  // 拖拽区整块可点击，但实际仍复用隐藏 file input，以保留浏览器原生文件选择能力。
  if (!canUpload.value || uploadBusy.value) return
  fileInput.value?.click()
}

function onDrop(event: DragEvent) {
  event.preventDefault()
  dragOver.value = false
  if (!canUpload.value || uploadBusy.value) return
  if (event.dataTransfer?.files?.length) addUploadFiles(event.dataTransfer.files)
}

onMounted(loadDirs)
onUnmounted(() => { disposed = true })
watch(() => route.query, () => {
  if (!loading.value && route.name === 'upload') applyRouteTarget()
})
</script>

<template>
  <section class="page-stack upload-page">
    <h1 v-if="visitor" class="visually-hidden">上传</h1>
    <header v-if="showHeaderLink || hasBlockedTarget" class="page-header split">
      <h1 v-if="!visitor">上传</h1>
      <div class="header-actions">
        <button v-if="hasBlockedTarget" class="ghost-btn" type="button" :disabled="loading || uploadBusy" @click="loadDirs">刷新共享位置</button>
        <RouterLink v-if="showHeaderLink" class="ghost-btn" :to="filesRoute"><AppIcon name="folder" :size="18" />{{ canViewTarget ? '查看文件' : '返回首页' }}</RouterLink>
      </div>
    </header>

    <StateBlock :loading="loading" :error="error" :retry-label="!dirs.length ? '重新加载' : ''" @retry="loadDirs" />
    <div v-if="sessionNotice" class="alert info" role="status" aria-live="polite">{{ sessionNotice }}</div>

    <EmptyState v-if="!loading && !error && !dirs.length && !uploadQueue.length" title="没有可上传的共享位置" />

    <div v-else-if="dirs.length || uploadQueue.length" class="upload-workbench">
      <div v-if="uploadQueue.length" class="upload-panel">
        <div class="section-heading">
          <h2 aria-live="polite" aria-atomic="true">
            <template v-if="allUploaded">{{ summary }}</template>
            <template v-else>{{ uploading ? '正在上传' : '上传队列' }}<span class="count-badge">{{ uploadQueue.length }}</span></template>
          </h2>
          <small v-if="readyToSend">共 {{ formatBytes(totalBytes) }}</small>
        </div>

        <ul class="upload-queue">
          <li v-for="item in uploadQueue" :key="item.id" :data-status="item.status">
            <AppIcon class="q-icon" :name="item.status === 'success' ? 'check' : item.status === 'error' ? 'alert-triangle' : 'file'" />
            <div class="q-file">
              <strong :id="item === currentUpload ? 'upload-current-file' : undefined" dir="auto">{{ item.savedName || item.file.name }}</strong>
              <small v-if="item.status === 'success' && item.savedName && item.savedName !== item.file.name">原文件名：<bdi>{{ item.file.name }}</bdi></small>
              <small>{{ item.status === 'success' ? '已保存到' : '保存到' }} <bdi>{{ item.dirName }}{{ item.path ? `/${item.path}` : '' }}</bdi></small>
              <small>
                {{ formatBytes(item.file.size) }}<template v-if="!allUploaded"> · <span class="q-status">{{
                  item.status === 'queued' ? '待上传'
                  : item.status === 'uploading' ? item.progress >= 100 ? '处理中…' : `上传中 ${item.progress}%`
                  : item.status === 'success' ? '已完成'
                  : item.status === 'cancelled' ? '已取消'
                  : item.error
                }}</span></template>
              </small>
              <div v-if="item.status !== 'success'" class="upload-progress" role="progressbar" :aria-valuenow="item.progress" aria-valuemin="0" aria-valuemax="100" :aria-label="`${item.file.name} 上传进度 ${item.progress}%`">
                <span :style="{ width: `${item.progress}%` }" />
              </div>
              <small v-if="item.status === 'uploading'" class="upload-progress-text">
                {{ formatBytes(item.loaded) }} / {{ formatBytes(item.total || item.file.size) }} · {{ formatSpeed(item.speedBps) }} · 剩余 {{ formatDuration(item.etaSeconds) }}
              </small>
            </div>
            <div class="q-actions">
              <button v-if="isRetryableUpload(item)" class="mini-btn" type="button" :aria-description="item.file.name" :disabled="uploadBusy" @click="retryUpload(item)">重试</button>
              <button v-if="item.status === 'unknown' && item.operationToken" class="mini-btn" type="button" :aria-description="item.file.name" :disabled="uploadBusy" @click="recheck(item)">查询结果</button>
              <button v-if="item === currentUpload && cancelButton" :key="cancelButton.key" v-bind="cancelButton.attrs" class="mini-btn danger" type="button"
                aria-describedby="upload-current-file upload-stop-note">停止本轮上传</button>
              <button v-if="item.status !== 'uploading'" class="mini-btn" :class="{ danger: item.status !== 'success' }" type="button" :aria-description="item.savedName || item.file.name" :disabled="uploadBusy" @click="removeUpload(item.id)">
                {{ item.status === 'success' ? '移除记录' : '移除' }}
              </button>
            </div>
          </li>
        </ul>

        <div v-if="!allUploaded" class="upload-summary" :class="{ 'is-ready': readyToSend }">
          <div :class="{ 'visually-hidden': readyToSend }">
            <strong role="status">{{ readyToSend ? `待上传 ${uploadQueue.length} 个文件` : summary }}</strong>
            <small>{{ formatBytes(finishedBytes) }} / {{ formatBytes(totalBytes) }}<template v-if="uploading"> · {{ formatSpeed(currentSpeed) }}</template></small>
            <p v-if="uploading" class="upload-limit-note" role="status">上传期间请勿关闭页面。</p>
          </div>
          <div class="upload-progress wide" :class="{ 'visually-hidden': readyToSend }" role="progressbar" :aria-valuenow="overallProgress" aria-valuemin="0" aria-valuemax="100" aria-label="整体上传进度"><span :style="{ width: `${overallProgress}%` }" /></div>
          <div v-if="cancelButton" class="upload-stop">
            <small id="upload-stop-note">停止后，本轮剩余文件不再上传，已保存的文件会保留。</small>
            <button :key="cancelButton.key" v-bind="cancelButton.attrs" class="ghost-btn danger" type="button"
              aria-describedby="upload-current-file upload-stop-note">停止本轮上传</button>
          </div>
          <button v-else-if="batchAction" class="primary-btn" type="button" :disabled="uploadBusy || loading" @click="uploadAll">{{ batchAction }}</button>
        </div>
        <RouterLink v-else-if="!showHeaderLink && !loading" class="ghost-btn" :to="filesRoute">
          <AppIcon name="folder" :size="18" />返回首页
        </RouterLink>
      </div>

      <aside v-if="dirs.length" class="upload-target-card">
        <h2><AppIcon name="monitor" />保存位置</h2>
        <small v-if="uploadQueue.length">更改位置只影响新添加的文件。</small>
        <label>共享位置
          <GlassSelect :model-value="selectedDirId" :options="dirOptions" aria-label="选择保存位置" placeholder="选择共享位置" :invalid="!selectedDir" :disabled="uploadBusy" @update:model-value="requestDirectoryChange" />
          <small v-if="selectedDir?.description">{{ selectedDir.description }}</small>
        </label>
        <div v-if="selectedDir && !rootOnly" class="upload-path-field">
          <label for="upload-target-path"><span>子文件夹（选填）</span></label>
          <input id="upload-target-path" v-model="targetPath" placeholder="留空使用共享位置" :disabled="uploadBusy"
            :aria-invalid="!!pathError" :aria-describedby="pathError ? 'upload-path-error' : undefined" @paste="onPathPaste" @input="pathPasteRejected = false" />
          <small v-if="pathError" id="upload-path-error" role="alert" class="field-error">{{ pathError }}</small>
        </div>
        <dl v-if="limits" class="upload-limits">
          <div><dt>单文件上限</dt><dd>{{ formatBytes(limits.uploadMaxFileBytes) }}</dd></div>
          <div><dt>单次上传上限</dt><dd>{{ formatBytes(limits.uploadMaxBytes) }}</dd></div>
        </dl>
      </aside>

      <section
        v-if="dirs.length"
        class="dropzone compact"
        :class="{ over: dragOver, 'has-files': uploadQueue.length > 0 }"
        aria-label="文件拖放区域"
        :aria-disabled="!canUpload || uploadBusy || !!pathError"
        @dragover.prevent="dragOver = canUpload && !uploadBusy && !pathError"
        @dragleave="dragOver = false"
        @drop="onDrop"
      >
        <div class="dropzone-symbol"><AppIcon name="upload" :size="24" /></div>
        <strong>{{ selectedDir ? '将文件拖到这里' : '请先选择保存位置' }}</strong>
        <button class="upload-btn" type="button" :disabled="uploadBusy || !canUpload || !!pathError" @click="chooseFiles"><AppIcon name="plus" />选择文件</button>
        <input ref="fileInput" hidden type="file" multiple :disabled="uploadBusy || !canUpload || !!pathError" @change="onFileChange" />
      </section>
    </div>
  </section>
</template>
