import { computed, ref, shallowRef, type Ref } from 'vue'
import type { CancelSource, UploadCheckResult } from '@/services/transferTransport'

export type UploadStatus = 'queued' | 'uploading' | 'success' | 'error' | 'cancelled' | 'unknown' | 'blocked'

export interface UploadItem {
  id: string
  operationId: string
  renewOperationOnRetry?: boolean
  operationToken?: string
  cancelSource?: CancelSource
  savedName?: string
  file: File
  status: UploadStatus
  progress: number
  loaded: number
  total: number
  error?: string
  controller?: AbortController
  speedBps?: number
  averageSpeedBps?: number
  etaSeconds?: number
  startedAt?: number
  lastLoaded?: number
  lastProgressAt?: number
}

export interface UploadProgress {
  loaded: number
  total: number
  percent: number
}

export interface UploadRunOptions {
  operationId: string
  onLeaseNetworkFailure: () => void
  onCancelled: () => void
  onUnconfirmed: (token?: string, cancelSource?: CancelSource) => void
  signal: AbortSignal
  onProgress: (progress: UploadProgress) => void
  batchIdentity?: string
}

export interface UploadBatchResult<T extends UploadItem> {
  queue: T[]
  stopped: boolean
  succeeded: number
  failed: number
  cancelled: number
  pending: number
}

export interface UploadBatchIdentityMismatch {
  capturedIdentity?: string
  currentIdentity?: string
}

export interface UseUploadQueueOptions<T extends UploadItem> {
  allowAppendDuringBatch?: boolean
  checkOperation?: (token: string) => Promise<UploadCheckResult>
  uploadFile: (item: T, options: UploadRunOptions) => Promise<void>
  acquireHold: () => () => void
  errorMessage: (error: unknown, item: T) => string
  getBatchIdentity?: () => string | undefined
  onBatchIdentityMismatch?: (mismatch: UploadBatchIdentityMismatch) => void | Promise<void>
  onItemSuccess?: (item: T) => void | Promise<void>
  shouldStopBatch?: (item: T, queue: T[]) => boolean | Promise<boolean>
  onBatchFinished?: (result: UploadBatchResult<T>) => void | Promise<void>
  now?: () => number
}

function newOperationId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

export function createUploadItem(id: string, file: File): UploadItem {
  return { id, operationId: newOperationId(), file, status: 'queued', progress: 0, loaded: 0, total: file.size }
}

export function isRetryableUpload(item: UploadItem) {
  return item.status === 'error' || item.status === 'cancelled'
}

export function canStartUpload(item: UploadItem) {
  return item.status === 'queued' || isRetryableUpload(item)
}

export function reconcileConservativeUploadedBytes(serverBytes: number, localSuccessfulBytes: number, refreshedServerBytes: number) {
  return Math.max(0, serverBytes + localSuccessfulBytes - refreshedServerBytes)
}

export function useUploadQueue<T extends UploadItem = UploadItem>(options: UseUploadQueueOptions<T>) {
  const queue = ref<T[]>([]) as Ref<T[]>
  const batchActive = ref(false)
  const stopRequested = ref(false)
  // Only count untouched entries from the stopped batch. A later selection
  // is not part of it, and removing a row must release its File immediately.
  const skipped = shallowRef<WeakSet<T>>()
  const stoppedNote = computed(() => {
    const batch = skipped.value
    if (!batch) return ''
    const count = queue.value.filter(item => item.status === 'queued' && batch.has(item)).length
    return count ? `本轮已停止，${count} 个未发送` : ''
  })
  let disposed = false
  let activeRelease: (() => void) | undefined

  interface RunContext {
    identityEnabled: boolean
    capturedIdentity?: string
    identityMismatchNotified: boolean
  }

  const uploading = computed(() => queue.value.some((item) => item.status === 'uploading'))
  const busy = computed(() => batchActive.value || uploading.value)
  const currentUpload = computed(() => queue.value.find((item) => item.status === 'uploading'))
  const hasPendingUploads = computed(() => queue.value.some(canStartUpload))
  const totalBytes = computed(() => queue.value.reduce((sum, item) => sum + item.file.size, 0))
  const finishedBytes = computed(() => queue.value.reduce((sum, item) => sum + (item.status === 'success' ? item.file.size : item.status === 'uploading' ? Math.min(item.loaded, item.file.size) : 0), 0))
  const finishedCount = computed(() => queue.value.filter((item) => item.status === 'success').length)
  const failedCount = computed(() => queue.value.filter(item => item.status === 'error' || item.status === 'blocked').length)
  const cancelledCount = computed(() => queue.value.filter(item => item.status === 'cancelled').length)
  const unknownCount = computed(() => queue.value.filter(item => item.status === 'unknown').length)
  const batchAction = computed(() => {
    if (uploading.value) return '上传中…'
    // 与 uploadAll 保持一致：已失效的目标和待确认的结果都不能重传。
    const queued = queue.value.filter(item => item.status === 'queued').length
    const retryable = queue.value.filter(isRetryableUpload).length
    if (queued && retryable) return `上传 ${queued} 项，重试 ${retryable} 项`
    if (queued) return unknownCount.value ? `上传 ${queued} 项` : '开始上传'
    return retryable > 1 ? `重试 ${retryable} 项` : ''
  })
  const overallProgress = computed(() => {
    if (!queue.value.length) return 0
    if (finishedCount.value === queue.value.length) return 100
    const ratio = totalBytes.value ? finishedBytes.value / totalBytes.value : finishedCount.value / queue.value.length
    return Math.min(99, Math.round(ratio * 100))
  })
  const outcomeSummary = computed(() => {
    const counts = []
    if (failedCount.value) counts.push(`${failedCount.value} 个失败`)
    if (cancelledCount.value) counts.push(`${cancelledCount.value} 个已取消`)
    if (unknownCount.value) counts.push(`${unknownCount.value} 个结果待确认`)
    return counts.join(' · ')
  })
  const summary = computed(() => {
    if (!queue.value.length) return ''
    if (uploading.value) return `上传中 ${overallProgress.value}%`
    if (finishedCount.value === queue.value.length) return `上传完成，共 ${finishedCount.value} 个文件。`
    return [`已完成 ${finishedCount.value} / ${queue.value.length}`, outcomeSummary.value, stoppedNote.value].filter(Boolean).join(' · ')
  })
  const currentSpeed = computed(() => queue.value.reduce((sum, item) => sum + (item.status === 'uploading' ? item.speedBps || 0 : 0), 0))

  function add(item: T) {
    if (disposed || (busy.value && !options.allowAppendDuringBatch)) return false
    queue.value.push(item)
    return true
  }

  function remove(id: string) {
    if (disposed || busy.value) return false
    const item = queue.value.find((entry) => entry.id === id)
    if (!item || item.status === 'uploading') return false
    queue.value = queue.value.filter((entry) => entry.id !== id)
    return true
  }

  function clear() {
    if (disposed || busy.value) return false
    queue.value = []
    return true
  }

  function readBatchIdentity() {
    try {
      const identity = options.getBatchIdentity?.()
      return typeof identity === 'string' && identity.trim() ? identity : undefined
    } catch {
      return undefined
    }
  }

  function captureRunContext(): RunContext {
    return {
      identityEnabled: options.getBatchIdentity !== undefined,
      capturedIdentity: readBatchIdentity(),
      identityMismatchNotified: false,
    }
  }

  function stopForIdentityMismatch(context: RunContext, currentIdentity = readBatchIdentity()) {
    stopRequested.value = true
    if (disposed || context.identityMismatchNotified) return
    context.identityMismatchNotified = true
    try {
      const notification = options.onBatchIdentityMismatch?.({
        capturedIdentity: context.capturedIdentity,
        currentIdentity,
      })
      if (notification) void notification.catch(() => {})
    } catch {
      // 身份变化通知失败不能让旧批次继续申请授权。
    }
  }

  function identityIsCurrent(context: RunContext) {
    if (!context.identityEnabled) return true
    const currentIdentity = readBatchIdentity()
    if (context.capturedIdentity && currentIdentity === context.capturedIdentity) return true
    stopForIdentityMismatch(context, currentIdentity)
    return false
  }

  function updateProgress(item: T, progress: UploadProgress) {
    const now = (options.now || Date.now)()
    if (!item.startedAt) item.startedAt = now
    const previousLoaded = item.lastLoaded ?? 0
    const previousAt = item.lastProgressAt ?? now
    const hasPrevious = item.lastProgressAt !== undefined
    const deltaSeconds = Math.max(0.001, (now - previousAt) / 1000)
    const instant = hasPrevious ? Math.max(0, (progress.loaded - previousLoaded) / deltaSeconds) : 0
    item.speedBps = hasPrevious ? (item.speedBps ? item.speedBps * 0.7 + instant * 0.3 : instant) : 0
    item.averageSpeedBps = progress.loaded > 0 ? progress.loaded / Math.max(0.001, (now - item.startedAt) / 1000) : 0
    item.loaded = progress.total > 0 ? Math.min(progress.loaded, progress.total) : progress.loaded
    item.total = progress.total || item.file.size
    item.progress = progress.percent
    item.etaSeconds = item.averageSpeedBps > 0 && item.total > item.loaded ? (item.total - item.loaded) / item.averageSpeedBps : undefined
    item.lastLoaded = progress.loaded
    item.lastProgressAt = now
  }

  function resetForUpload(item: T) {
    if (item.renewOperationOnRetry) {
      item.operationId = newOperationId()
      item.renewOperationOnRetry = false
    }
    item.status = 'uploading'
    item.progress = 0
    item.loaded = 0
    item.total = item.file.size
    item.speedBps = 0
    item.averageSpeedBps = 0
    item.etaSeconds = undefined
    item.startedAt = undefined
    item.lastLoaded = 0
    item.lastProgressAt = undefined
    item.error = undefined
    item.controller = undefined
  }

  async function markSuccess(item: T, context: RunContext) {
    item.progress = 100
    item.loaded = item.file.size
    item.total = item.file.size
    item.status = 'success'
    item.error = undefined
    item.operationToken = undefined
    item.cancelSource = undefined
    if (!disposed && identityIsCurrent(context)) {
      try {
        await options.onItemSuccess?.(item)
      } catch {
        // 后处理失败不能把已经完成的上传回滚成失败。
      }
    }
  }

  async function runItem(item: T, context: RunContext) {
    if (!canStartUpload(item) || !identityIsCurrent(context)) return false
    resetForUpload(item)
    const controller = new AbortController()
    let unconfirmed = false
    let cancelled = false
    item.controller = controller
    try {
      const runOptions: UploadRunOptions = {
        operationId: item.operationId,
        onLeaseNetworkFailure: () => { item.renewOperationOnRetry = true },
        onCancelled: () => { cancelled = true },
        onUnconfirmed: (token, cancelSource) => {
          unconfirmed = true
          item.operationToken = token
          item.cancelSource = cancelSource
        },
        signal: controller.signal,
        onProgress: (progress) => updateProgress(item, progress),
      }
      if (context.identityEnabled) runOptions.batchIdentity = context.capturedIdentity
      await options.uploadFile(item, runOptions)
      await markSuccess(item, context)
      return true
    } catch (error) {
      if (unconfirmed || (error as { code?: string } | null)?.code === 'upload_operation_conflict') {
        item.status = 'unknown'
        item.error = item.operationToken ? '尚未确认是否已保存，请稍后查询。' : '无法确认是否已保存。请查看保存位置，或联系接收方确认。'
        stopRequested.value = true
        return false
      }
      if (cancelled) {
        item.status = 'cancelled'
        return false
      }
      item.status = 'error'
      if (!disposed) {
        try {
          item.error = options.errorMessage(error, item)
        } catch {
          item.error = '上传失败。'
        }
        identityIsCurrent(context)
      }
      return false
    } finally {
      item.controller = undefined
    }
  }

  function acquireRunHold() {
    const release = options.acquireHold()
    let released = false
    const releaseOnce = () => {
      if (released) return
      released = true
      release()
    }
    activeRelease = releaseOnce
    return releaseOnce
  }

  function batchResult(): UploadBatchResult<T> {
    return {
      queue: queue.value,
      stopped: stopRequested.value,
      succeeded: queue.value.filter((item) => item.status === 'success').length,
      failed: failedCount.value,
      cancelled: cancelledCount.value,
      pending: queue.value.length - finishedCount.value,
    }
  }

  async function runBatch(pending: T[], checkOnly = false) {
    if (disposed || busy.value) return false
    stopRequested.value = false
    const context = captureRunContext()
    if (!identityIsCurrent(context)) return false
    if (!checkOnly) skipped.value = undefined
    batchActive.value = true
    const release = acquireRunHold()
    try {
      for (const item of pending) {
        if (disposed || stopRequested.value) break
        if (!queue.value.includes(item)) continue
        if (!identityIsCurrent(context)) break
        if (checkOnly) await checkItem(item, context)
        else await runItem(item, context)
        if (disposed) break
        if (!identityIsCurrent(context)) break
        if (stopRequested.value) break
        let shouldStop = false
        try {
          shouldStop = await options.shouldStopBatch?.(item, queue.value) || false
        } catch {
          shouldStop = false
        }
        if (disposed) break
        if (!identityIsCurrent(context)) break
        if (shouldStop) {
          stopRequested.value = true
          break
        }
      }
      if (!disposed && identityIsCurrent(context)) {
        try {
          await options.onBatchFinished?.(batchResult())
        } catch {
          // 汇总通知失败不改变队列中各文件的最终状态。
        }
      }
      return true
    } finally {
      if (!checkOnly && stopRequested.value) skipped.value = new WeakSet(pending.filter(item => item.status === 'queued'))
      batchActive.value = false
      release()
      if (activeRelease === release) activeRelease = undefined
    }
  }

  function uploadAll() {
    return runBatch(queue.value.filter(canStartUpload))
  }

  async function retry(item: T) {
    if (!queue.value.includes(item) || !canStartUpload(item)) return false
    return runBatch([item])
  }

  async function checkItem(item: T, context: RunContext) {
    if (!item.operationToken || !options.checkOperation) return
    try {
      const result = await options.checkOperation(item.operationToken)
      if (result.autoSealed) item.cancelSource ??= 'automatic'
      if (result.state === 'completed') {
        item.savedName = result.fileName
        await markSuccess(item, context)
      } else if (result.state === 'failed' || result.state === 'cancelled') {
        item.operationToken = undefined
        item.status = result.state === 'cancelled' && item.cancelSource !== 'automatic' ? 'cancelled' : 'error'
        item.cancelSource = undefined
        item.error = item.status === 'cancelled' ? undefined : '文件未保存，可重试。'
      } else {
        item.error = result.state === 'unknown' ? '暂时无法确认结果，请稍后再查。' : '服务器仍在处理，请稍后再查。'
      }
    } catch {
      item.error = '暂时无法确认结果，请稍后再查。'
    }
  }

  async function recheck(item: T) {
    if (!queue.value.includes(item) || item.status !== 'unknown' || !item.operationToken) return false
    return runBatch([item], true)
  }

  function cancel(item: T) {
    if (item.status !== 'uploading' || !item.controller) return false
    stopRequested.value = true
    item.controller.abort()
    return true
  }

  function cancelCurrent() {
    return currentUpload.value ? cancel(currentUpload.value) : false
  }

  function stopBatch() {
    stopRequested.value = true
  }

  function dispose() {
    disposed = true
    stopRequested.value = true
    activeRelease?.()
    activeRelease = undefined
  }

  return {
    queue,
    batchActive,
    stopRequested,
    uploading,
    busy,
    currentUpload,
    hasPendingUploads,
    totalBytes,
    finishedBytes,
    finishedCount,
    failedCount,
    cancelledCount,
    unknownCount,
    outcomeSummary,
    stoppedNote,
    batchAction,
    summary,
    overallProgress,
    currentSpeed,
    add,
    remove,
    clear,
    uploadAll,
    retry,
    recheck,
    cancel,
    cancelCurrent,
    stopBatch,
    dispose,
  }
}
