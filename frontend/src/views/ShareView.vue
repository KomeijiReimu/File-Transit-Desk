<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRoute } from 'vue-router'
import { ApiError, api } from '@/api'
import AppIcon from '@/components/AppIcon.vue'
import ConfirmDialog from '@/components/ConfirmDialog.vue'
import EmptyState from '@/components/EmptyState.vue'
import StateBlock from '@/components/StateBlock.vue'
import { useUploadCancelButton } from '@/composables/useUploadCancelButton'
import { createUploadItem, reconcileConservativeUploadedBytes, useUploadQueue } from '@/composables/useUploadQueue'
import type { TokenInfo } from '@/types'
import { buildTransferUrl, formatBytes, formatDate, formatDuration, formatSpeed } from '@/utils'

const route = useRoute()
// App 按 token 重建分享页。旧组件的异步回调只认创建时的链接。
const token = String(route.params.token || '')
let disposed = false
const isCurrent = () => !disposed && route.params.token === token

const info = ref<TokenInfo | null>(null)
const confirmedTokenType = ref<TokenInfo['type']>()
const loading = ref(true)
const error = ref('')
const downloading = ref(false)
const downloadStarted = ref(false)

const tokenType = computed(() => info.value?.type || info.value?.kind || confirmedTokenType.value)
const isUpload = computed(() => tokenType.value === 'upload')
const isDownload = computed(() => tokenType.value === 'download')

const validFlag = computed(() => {
  // 公开信息接口会返回 valid；这里保留本地兜底判断，兼容旧后端或缓存响应。
  if (!info.value) return false
  if (typeof info.value.valid === 'boolean') return info.value.valid
  if (info.value.revoked) return false
  if (info.value.expiresAt && new Date(info.value.expiresAt).getTime() < Date.now()) return false
  const maxUses = info.value.maxUses
  const uses = info.value.uses ?? info.value.used ?? 0
  if (typeof maxUses === 'number' && maxUses > 0 && uses >= maxUses) return false
  return true
})

const reasonLabel = computed(() => {
  if (!info.value) return ''
  if (validFlag.value) return ''
  const reason = info.value.reason
  if (reason === 'revoked' || info.value.revoked) return '该分享链接已被撤销。'
  if (reason === 'expired') return '该分享链接已超过有效期。'
  if (reason === 'exhausted') return '该分享链接已达到使用次数上限。'
  if (reason === 'upload_quota_exhausted') return '该上传链接已达到累计上传容量上限。'
  if (reason === 'resource_unavailable' || reason === 'resource_binding_invalid') return '分享内容已不可用，请联系分享者。'
  if (reason === 'permission_disabled') return '该分享对应的权限已关闭。'
  return '该分享链接当前不可用。'
})

const downloadSize = computed(() => {
  const size = info.value?.fileSize
  return isDownload.value && typeof size === 'number' && Number.isFinite(size) && size >= 0 ? formatBytes(size) : ''
})

// 只展示公开名称和相对位置，不用内部目录 ID 或主机路径补全缺失字段。
function publicLocation(value?: string) {
  const text = value?.trim() || ''
  return /^(?:[\\/]|[a-z]:)|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(text) ? '' : text
}
// 最后一次使用后，刷新可能只返回失效原因。回执只保留本次上传已公开的位置。
const receiptLocation = ref({ name: '', path: '' })
const locationName = computed(() => publicLocation(info.value?.dirName) || (allUploaded.value ? receiptLocation.value.name : ''))
const locationPath = computed(() => publicLocation(info.value?.path) || (allUploaded.value ? receiptLocation.value.path : ''))

const headline = computed(() => {
  if (!info.value) return '正在准备分享…'
  if (isUpload.value && finishedCount.value) return allUploaded.value ? '上传完成' : `已上传 ${finishedCount.value} 个文件`
  if (isUpload.value && unknownCount.value) return '上传结果待确认'
  if (!validFlag.value && !downloadStarted.value) return '分享不可用'
  return isUpload.value ? '发送文件' : (locationPath.value.split(/[\\/]/).filter(Boolean).pop() || locationName.value || '下载文件')
})

const usesLabel = computed(() => {
  if (!info.value) return ''
  const used = info.value.uses ?? info.value.used
  const max = info.value.maxUses
  if (used === undefined || max === undefined) return ''
  if (max <= 0) return `已使用 ${used} 次 · 不限次数`
  return `已使用 ${used} / ${max} 次`
})
const remainingUploadBytes = computed(() => {
  const max = info.value?.uploadMaxBytes || 0
  if (!max) return 0
  return Math.max(0, max - (info.value?.uploadedBytes || 0) - uploadedBytesSinceInfo.value)
})
const extensionPolicyLabel = computed(() => {
  const allowed = info.value?.allowedExtensions || []
  const blocked = info.value?.blockedExtensions || []
  if (allowed.length) return `允许：${allowed.join('、')}`
  if (blocked.length) return `不允许：${blocked.join('、')}`
  return '文件类型不限'
})

async function loadInfo() {
  loading.value = true
  error.value = ''
  try {
    const response = await api.publicTokenInfo(token)
    if (!isCurrent()) return
    info.value = response
    confirmedTokenType.value = info.value.type || info.value.kind || confirmedTokenType.value
    uploadedBytesSinceInfo.value = 0
  } catch (err) {
    error.value = err instanceof ApiError ? err.message : '链接信息获取失败。'
    info.value = null
  } finally {
    loading.value = false
  }
}

async function startPublicDownload() {
  if (!validFlag.value || downloading.value) return
  downloading.value = true
  downloadStarted.value = false
  error.value = ''
  try {
    const lease = await api.createPublicDownloadLease(token)
    if (!isCurrent()) return
    // 公开下载先兑换票据：只消耗一次使用次数，后续 Range 续传不会重复扣次。
    window.location.assign(buildTransferUrl(lease.url))
    downloadStarted.value = true
    try {
      const response = await api.publicTokenInfo(token)
      if (isCurrent()) info.value = response
    } catch { /* 发起下载后刷新失败不改变操作结果。 */ }
  } catch (err) {
    error.value = err instanceof ApiError ? err.message : '下载链接创建失败，请稍后重试。'
  } finally {
    downloading.value = false
  }
}

// 上传队列只存在于当前页面内，刷新或关闭页面不会保留待上传文件，避免持久化本地文件引用。
const dragOver = ref(false)
const fileInput = ref<HTMLInputElement | null>(null)
let counter = 0
const uploadedBytesSinceInfo = ref(0)
const nextId = () => `up-${Date.now()}-${++counter}`

const {
  queue,
  uploading,
  currentUpload,
  busy: uploadBusy,
  hasPendingUploads,
  totalBytes,
  finishedBytes,
  finishedCount,
  summary,
  unknownCount,
  batchAction,
  overallProgress,
  currentSpeed,
  add: addUploadItem,
  remove: removeItem,
  uploadAll: runUploadAll,
  retry: retryItem,
  recheck,
  cancel: cancelUpload,
  dispose: disposeUploadQueue,
} = useUploadQueue({
  acquireHold: () => () => {},
  getBatchIdentity: () => isCurrent() ? token : undefined,
  checkOperation: key => api.checkUploadOperation(key),
  errorMessage: uploadErrorMessage,
  uploadFile: async (item, options) => {
    const result = await api.publicUpload(token, item.file, { ...options, canStartTransfer: isCurrent })
    item.savedName = result.fileName
  },
  onItemSuccess: async (item) => {
    const previousServerBytes = info.value?.uploadedBytes || 0
    uploadedBytesSinceInfo.value += item.file.size
    const previous = info.value
    receiptLocation.value = { name: publicLocation(previous?.dirName), path: publicLocation(previous?.path) }
    const uses = (previous?.uses ?? previous?.used ?? 0) + 1
    if (previous?.maxUses && uses >= previous.maxUses) {
      info.value = { ...previous, uses, valid: false, reason: 'exhausted' }
    } else if (previous) previous.uses = uses
    const refreshed = await api.publicTokenInfo(token)
    if (!isCurrent()) return
    uploadedBytesSinceInfo.value = reconcileConservativeUploadedBytes(
      previousServerBytes,
      uploadedBytesSinceInfo.value,
      refreshed.uploadedBytes || 0,
    )
    if (validFlag.value || refreshed.valid === false) info.value = refreshed
  },
  shouldStopBatch: (_item, queue) => !validFlag.value && queue.some((item) => item.status === 'queued' || item.status === 'error'),
})

const cancelButton = useUploadCancelButton(currentUpload, cancelUpload)
const allUploaded = computed(() => finishedCount.value > 0 && finishedCount.value === queue.value.length)

function pickFiles() {
  if (!validFlag.value || uploadBusy.value) return
  fileInput.value?.click()
}

function addFiles(files: FileList | File[]) {
  if (!validFlag.value || uploadBusy.value) return
  const list = Array.from(files || [])
  const maxFileBytes = info.value?.uploadMaxFileBytes || 0
  const maxRequestBytes = info.value?.uploadRequestMaxBytes || 0
  const allowed = info.value?.allowedExtensions || []
  const blocked = info.value?.blockedExtensions || []
  for (const file of list) {
    const ext = fileExtension(file.name)
    if (blocked.includes(ext) || (allowed.length && !allowed.includes(ext))) {
      error.value = `不允许上传“${file.name}”这种文件类型。`
      return
    }
    if (maxFileBytes > 0 && file.size > maxFileBytes) {
      error.value = `“${file.name}” 大小为 ${formatBytes(file.size)}，超过单文件上限 ${formatBytes(maxFileBytes)}。`
      return
    }
    if (maxRequestBytes > 0 && file.size > maxRequestBytes) {
      error.value = `“${file.name}” 超过单次上传上限 ${formatBytes(maxRequestBytes)}。`
      return
    }
  }
  const maxBytes = info.value?.uploadMaxBytes || 0
  const usedBytes = (info.value?.uploadedBytes || 0) + uploadedBytesSinceInfo.value
  if (maxBytes > 0) {
    let projected = usedBytes + queue.value.reduce((sum, item) => sum + (item.status === 'success' ? 0 : item.file.size), 0)
    for (const file of list) {
      projected += file.size
      if (projected > maxBytes) {
        error.value = `“${file.name}” 会超过该上传链接的剩余容量。`
        return
      }
    }
  }
  error.value = ''
  for (const file of list) {
    // 使用本地唯一 ID 跟踪状态，避免同名文件在队列中互相覆盖。
    addUploadItem(createUploadItem(nextId(), file))
  }
}

function fileExtension(name: string) {
  const index = name.lastIndexOf('.')
  return index > -1 ? name.slice(index).toLowerCase() : ''
}

function uploadErrorMessage(err: unknown) {
  if (err instanceof ApiError) {
    if ((err.details as { aborted?: boolean } | undefined)?.aborted) return '上传已取消。'
    if (err.status === 413) return err.message || '文件超过上传大小限制。'
    if (err.status === 0) return err.message
    return err.message
  }
  return '上传失败，请稍后重试。'
}

function onFileChange(event: Event) {
  const input = event.target as HTMLInputElement
  if (input.files?.length) addFiles(input.files)
  input.value = ''
}

function onDrop(event: DragEvent) {
  event.preventDefault()
  dragOver.value = false
  if (event.dataTransfer?.files?.length) addFiles(event.dataTransfer.files)
}

function onDragOver(event: DragEvent) {
  event.preventDefault()
  if (uploadBusy.value) return
  dragOver.value = true
}

function needsConfirmation() {
  return uploadBusy.value || hasPendingUploads.value || unknownCount.value > 0
}

const leaveDialogOpen = ref(false)
const leaveMessage = '上传队列中仍有未完成或结果待确认的文件。离开后队列会清空，已发出的文件仍可能保存。'
let resolveLeave: ((leave: boolean) => void) | undefined

function finishLeave(leave: boolean) {
  leaveDialogOpen.value = false
  resolveLeave?.(leave)
  resolveLeave = undefined
}

function confirmLeave() {
  finishLeave(false)
  if (!needsConfirmation()) return true
  return new Promise<boolean>(resolve => {
    resolveLeave = resolve
    leaveDialogOpen.value = true
  })
}

onBeforeRouteLeave(confirmLeave)
onBeforeRouteUpdate(to => to.params.token === token || confirmLeave())

function beforeUnload(event: BeforeUnloadEvent) {
  if (!needsConfirmation()) return
  event.preventDefault()
  event.returnValue = leaveMessage
}

async function uploadAll() {
  if (!validFlag.value || uploadBusy.value) return
  error.value = ''
  await runUploadAll()
}

onMounted(() => {
  loadInfo()
  window.addEventListener('beforeunload', beforeUnload)
})
onUnmounted(() => {
  disposed = true
  finishLeave(false)
  window.removeEventListener('beforeunload', beforeUnload)
  disposeUploadQueue()
})
</script>

<template>
  <main id="main-content" class="share-page" tabindex="-1" data-route-focus>
    <div class="share-shell ft-glass">
      <StateBlock :loading="loading" :error="error" :retry-label="!info ? '重新加载' : ''" @retry="loadInfo" />

      <article v-if="info" class="share-card" :data-kind="tokenType">
        <div class="share-file-heading">
          <span class="share-file-icon" :class="{ unavailable: !validFlag && !finishedCount && !downloadStarted }"><AppIcon :name="!validFlag && !finishedCount && !downloadStarted ? 'alert-triangle' : isUpload ? 'inbox' : 'file'" :size="28" /></span>
          <h1 aria-live="polite">{{ headline }}</h1>
        </div>

        <!-- Download mode -->
        <template v-if="isDownload">
          <div v-if="downloadStarted" class="alert info" role="status">已发起下载，请在浏览器中查看进度。</div>
          <div v-if="validFlag" class="share-actions">
            <button class="primary-btn big" type="button" :disabled="downloading" @click="startPublicDownload">
              <AppIcon name="download" :size="20" />
              {{ downloading && !downloadStarted ? '准备下载…' : '下载文件' }}
            </button>
          </div>
          <div v-else-if="!downloadStarted" class="alert error" role="alert">{{ reasonLabel }}</div>
        </template>

        <!-- Upload mode -->
        <template v-else-if="isUpload">
          <template v-if="validFlag">
            <section
              class="dropzone"
              :class="{ over: dragOver, 'has-files': queue.length > 0 }"
              aria-label="文件拖放区域"
              @dragover="onDragOver"
              @dragleave="dragOver = false"
              @drop="onDrop"
            >
              <div class="dropzone-symbol"><AppIcon name="upload" :size="24" /></div>
              <strong>将文件拖到这里</strong>
              <button class="upload-btn" type="button" :disabled="uploadBusy" @click="pickFiles"><AppIcon name="plus" />选择文件</button>
              <input ref="fileInput" hidden type="file" multiple :disabled="uploadBusy" @change="onFileChange" />
            </section>

            <div class="upload-constraints" aria-label="上传限制">
              <div v-if="info.uploadMaxFileBytes"><span>单文件上限</span><strong>{{ formatBytes(info.uploadMaxFileBytes) }}</strong></div>
              <div v-if="info.uploadRequestMaxBytes"><span>单次上限</span><strong>{{ formatBytes(info.uploadRequestMaxBytes) }}</strong></div>
              <div v-if="info.uploadMaxBytes"><span>剩余容量</span><strong>{{ formatBytes(remainingUploadBytes) }}</strong></div>
              <div><span>文件类型</span><strong>{{ extensionPolicyLabel }}</strong></div>
            </div>

          </template>
          <div v-else-if="!finishedCount || finishedCount < queue.length" class="alert" :class="finishedCount || unknownCount ? 'info' : 'error'" role="status">{{ reasonLabel }}</div>

            <div v-if="queue.length && !allUploaded" class="share-actions share-upload-actions">
              <div class="upload-summary share-upload-summary">
                <div>
                  <strong role="status">{{ summary }}</strong>
                  <small>{{ formatBytes(finishedBytes) }} / {{ formatBytes(totalBytes) }}<template v-if="uploading"> · {{ formatSpeed(currentSpeed) }}</template></small>
                </div>
                <div class="upload-progress wide" role="progressbar" :aria-valuenow="overallProgress" aria-valuemin="0" aria-valuemax="100" aria-label="整体上传进度"><span :style="{ width: `${overallProgress}%` }" /></div>
                <div v-if="cancelButton" class="upload-stop">
                  <small id="share-stop-note">停止后，本轮剩余文件不再上传，已保存的文件会保留。</small>
                  <button :key="cancelButton.key" v-bind="cancelButton.attrs" class="ghost-btn danger" type="button"
                    aria-describedby="share-current-file share-stop-note">停止本轮上传</button>
                </div>
                <button v-else-if="validFlag && batchAction" class="primary-btn" type="button" :disabled="uploadBusy" @click="uploadAll">{{ batchAction }}</button>
              </div>
            </div>

            <ul v-if="queue.length" class="upload-queue">
              <li v-for="item in queue" :key="item.id" :data-status="item.status">
                <AppIcon class="q-icon" :name="item.status === 'success' ? 'check' : item.status === 'error' ? 'alert-triangle' : 'file'" />
                <div class="q-file">
                  <strong :id="item === currentUpload ? 'share-current-file' : undefined">{{ item.savedName || item.file.name }}</strong>
                  <small>
                    {{ formatBytes(item.file.size) }}<template v-if="!allUploaded"> · <span class="q-status">{{
                      item.status === 'queued' ? '待上传'
                      : item.status === 'uploading' ? item.progress >= 100 ? '处理中…' : `上传中 ${item.progress}%`
                      : item.status === 'success' ? '已完成'
                      : item.error || '失败'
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
                  <button v-if="validFlag && item.status === 'error'" class="mini-btn" type="button" :aria-description="item.file.name" :disabled="uploadBusy" @click="retryItem(item)">重试</button>
                  <button v-if="item.status === 'unknown' && item.operationToken" class="mini-btn" type="button" :aria-description="item.file.name" :disabled="uploadBusy" @click="recheck(item)">查询结果</button>
                  <button v-if="item === currentUpload && cancelButton" :key="cancelButton.key" v-bind="cancelButton.attrs" class="mini-btn danger" type="button"
                    aria-describedby="share-current-file share-stop-note">停止本轮上传</button>
                  <button v-if="item.status !== 'uploading'" class="mini-btn" :class="{ danger: item.status !== 'success' }" type="button" :aria-description="item.savedName || item.file.name" :disabled="uploadBusy" @click="removeItem(item.id)">
                    {{ item.status === 'success' ? '移除记录' : '移除' }}
                  </button>
                </div>
              </li>
            </ul>
        </template>

        <div v-else-if="!validFlag" class="alert error" role="alert">{{ reasonLabel }}</div>
        <template v-else>
          <EmptyState title="无法识别分享类型，请联系分享者。" />
        </template>
        <footer v-if="info.expiresAt || usesLabel || downloadSize || locationName || locationPath" class="share-footer">
          <dl v-if="info.expiresAt || usesLabel || downloadSize" class="share-meta">
            <div v-if="downloadSize"><dt>文件大小</dt><dd>{{ downloadSize }}</dd></div>
            <div v-if="info.expiresAt"><dt>有效期至</dt><dd>{{ formatDate(info.expiresAt) }}</dd></div>
            <div v-if="usesLabel"><dt>使用情况</dt><dd>{{ usesLabel }}</dd></div>
          </dl>
          <details v-if="locationName || locationPath" class="share-location">
            <summary>{{ isUpload ? '查看保存位置' : '查看文件位置' }}</summary>
            <dl class="share-meta">
              <div v-if="locationName"><dt>共享位置</dt><dd>{{ locationName }}</dd></div>
              <div v-if="locationPath"><dt>路径</dt><dd><code>{{ locationPath }}</code></dd></div>
            </dl>
          </details>
        </footer>
      </article>
      <ConfirmDialog
        :open="leaveDialogOpen"
        title="离开上传页面？"
        :message="leaveMessage"
        confirm-label="离开页面"
        cancel-label="留在此页"
        danger
        @cancel="finishLeave(false)"
        @confirm="finishLeave(true)"
      />
    </div>
  </main>
</template>
