import { effectScope, getCurrentInstance, ref, watch, type App } from 'vue'
import { api, ApiError } from '@/api'
import { authState } from '@/auth'
import { currentSessionBinding } from '@/authEpoch'
import { createUploadItem, useUploadQueue, type UploadItem } from '@/composables/useUploadQueue'
import { acquireUploadSessionHold } from '@/useSessionActivity'
import { clearStagedFiles } from './transferIntake'
import { requestTransferLease } from './transferTransport'

interface SessionFile extends UploadItem {
  readonly dirId: string
  readonly resourceVersion?: string
  readonly path: string
  readonly dirName: string
}

export const locationChangedMessage = '共享位置已变，请重新选择位置和文件。'

function createSessionTransfers(binding?: string) {
  const sessionNotice = ref('')
  let expired = false
  let invalidated = false
  let sending = false
  let counter = 0

  function invalidate() {
    invalidated = true
    sessionNotice.value = binding ? '登录账号已变化，剩余文件已停止上传。' : '请重新登录后再上传文件。'
  }

  const state = useUploadQueue<SessionFile>({
    allowAppendDuringBatch: true,
    acquireHold: acquireUploadSessionHold,
    getBatchIdentity: () => !invalidated && currentSessionBinding() === binding ? binding : undefined,
    onBatchIdentityMismatch: invalidate,
    errorMessage(error, item) {
      if (error instanceof ApiError) {
        if (error.code === 'session_subject_changed') invalidate()
        if (error.code === 'resource_version_changed') {
          blockTarget(item)
          return locationChangedMessage
        }
        return error.message
      }
      return '上传失败，请稍后重试。'
    },
    checkOperation: token => api.checkUploadOperation(token),
    async uploadFile(item, options) {
      const lease = await requestTransferLease(() => api.createUploadLease({
        dirId: item.dirId, path: item.path, fileName: item.file.name, fileSize: item.file.size,
        resourceVersion: item.resourceVersion,
        operationId: item.operationId,
      }), options, ApiError)
      if (invalidated || currentSessionBinding() !== binding) {
        throw new ApiError('登录账号已变化，上传未开始。', 409, undefined, 'session_subject_changed')
      }
      sending = true
      try {
        const response = await api.uploadByLease(lease, item.file, options)
        item.savedName = response.fileName
      } finally {
        sending = false
        if (invalidated) window.removeEventListener('beforeunload', beforeUnload)
      }
    },
    onBatchFinished({ pending }) {
      if (!expired || invalidated) return
      sessionNotice.value = pending ? '本轮上传已停止，请重新登录后继续。' : '上传完成。登录状态已过期，请重新登录后查看文件。'
      invalidated = true
      window.dispatchEvent(new Event('ft:auth-expired'))
    },
  })

  // 原目标失效后，同版本的待传文件只能移除。刷新目录不会把旧队列重新绑定到新目标。
  function blockTarget(item: SessionFile) {
    state.stopBatch()
    for (const entry of state.queue.value) {
      if (entry.dirId !== item.dirId || entry.resourceVersion !== item.resourceVersion) continue
      if (entry.status !== 'queued' && entry.status !== 'error') continue
      entry.status = 'blocked'
      entry.error = locationChangedMessage
    }
  }

  function enqueue(files: File[], dirId: string, path: string, dirName: string, resourceVersion?: string) {
    if (invalidated || expired || binding !== currentSessionBinding()) return invalidate()
    for (const file of files) {
      state.add({ ...createUploadItem(`local-${++counter}`, file), dirId, path, dirName, resourceVersion })
    }
  }

  function onExpired() {
    if (!state.busy.value || invalidated || binding !== currentSessionBinding()) return
    expired = true
    state.stopBatch()
    sessionNotice.value = '登录状态已过期。当前上传可以完成，其余文件已暂停。'
  }

  function beforeUnload(event: BeforeUnloadEvent) {
    if (!state.busy.value && !state.hasPendingUploads.value && !state.unknownCount.value) return
    event.preventDefault()
    event.returnValue = true
  }
  window.addEventListener('beforeunload', beforeUnload)
  window.addEventListener('ft:upload-session-expired', onExpired)

  function dispose() {
    invalidated = true
    state.dispose()
    if (!sending) window.removeEventListener('beforeunload', beforeUnload)
    window.removeEventListener('ft:upload-session-expired', onExpired)
  }

  return { ...state, enqueue, sessionNotice, dispose }
}

// 生命周期跟随应用，而不是上传页或浮窗；切换主体后旧请求只可完成，不能再消费队列。
type Session = ReturnType<typeof createSessionTransfers>
const sessions = new WeakMap<App, { state?: Session }>()

export function useSessionTransfers() {
  const app = getCurrentInstance()!.appContext.app
  let session = sessions.get(app)
  if (!session) {
    session = {}
    sessions.set(app, session)
    const scope = effectScope(true)
    function release() {
      session?.state?.dispose()
      if (session) session.state = undefined
      clearStagedFiles()
    }
    scope.run(() => watch(() => authState.user?.sessionBinding, release, { flush: 'sync' }))
    app.onUnmount(() => {
      release()
      sessions.delete(app)
      scope.stop()
    })
  }
  return session.state ??= createSessionTransfers(currentSessionBinding())
}
