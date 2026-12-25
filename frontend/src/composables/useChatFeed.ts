import { computed, ref } from 'vue'
import { ApiError, api } from '@/api'
import { chatErrorMessage } from '@/chatErrors'
import { createChatProjection, normalizeChatMessage } from '@/features/chat/chatProjection'
import type {
  ChatBatchDeleteResponse,
  ChatCapabilities,
  ChatChangesResponse,
  ChatClearResponse,
  ChatHistoryResponse,
  ChatMutationResponse,
} from '@/types'

export {
  chatWatermarkIsNewer, normalizeChatMessage,
  type ChatMessageWatermark, type ChatProjectionSource,
} from '@/features/chat/chatProjection'

export interface ChatApiClient {
  chatCapabilities: (signal?: AbortSignal) => Promise<ChatCapabilities>
  chatMessages: (admin: boolean, params?: { beforeId?: number; limit?: number }, signal?: AbortSignal) => Promise<ChatHistoryResponse>
  chatChanges: (admin: boolean, params: { afterSeq: number; generation: number; limit?: number }, signal?: AbortSignal) => Promise<ChatChangesResponse>
  createChatMessage: (body: string, signal?: AbortSignal) => Promise<ChatMutationResponse>
  withdrawChatMessage: (id: number, signal?: AbortSignal) => Promise<ChatMutationResponse>
  deleteChatMessage: (id: number, signal?: AbortSignal) => Promise<ChatMutationResponse>
  batchDeleteChatMessages: (ids: number[], signal?: AbortSignal) => Promise<ChatBatchDeleteResponse>
  clearChatMessages: (expectedGeneration: number, expectedLatestChangeSeq: number, signal?: AbortSignal) => Promise<ChatClearResponse>
}

export interface UseChatFeedOptions {
  admin: boolean
  active?: boolean
  subjectKey?: string
  revalidateAuth?: () => Promise<unknown> | unknown
  onProjectionInvalidated?: () => void
  client?: ChatApiClient
  pollIntervalMs?: number
  maxBackoffMs?: number
  maxChangePagesPerSync?: number
  maxConsecutiveResets?: number
  random?: () => number
}

export interface ChatFeedBinding {
  subjectKey: string
  admin: boolean
  active: boolean
}

const DEFAULT_POLL_INTERVAL_MS = 3_000
const DEFAULT_MAX_BACKOFF_MS = 30_000
const DEFAULT_MAX_CHANGE_PAGES = 10
const DEFAULT_MAX_CONSECUTIVE_RESETS = 2

function isAbortError(error: unknown) {
  return (error instanceof ApiError && error.aborted)
    || (error instanceof DOMException && error.name === 'AbortError')
}

interface ChatRequestContext {
  revision: number
  generation: number | null
  admin: boolean
  subjectKey: string
}

export function useChatFeed(options: UseChatFeedOptions) {
  const client = options.client || api
  const pollIntervalMs = options.pollIntervalMs || DEFAULT_POLL_INTERVAL_MS
  const maxBackoffMs = options.maxBackoffMs || DEFAULT_MAX_BACKOFF_MS
  const maxChangePages = options.maxChangePagesPerSync || DEFAULT_MAX_CHANGE_PAGES
  const maxConsecutiveResets = options.maxConsecutiveResets || DEFAULT_MAX_CONSECUTIVE_RESETS
  const random = options.random || Math.random
  let binding: ChatFeedBinding = {
    subjectKey: options.subjectKey || `legacy:${options.admin ? 'admin' : 'user'}`,
    admin: options.admin,
    active: options.active ?? true,
  }

  let authorizationBlocked = false
  const projection = createChatProjection(() => binding.admin && binding.active && !authorizationBlocked)
  const { generation, cursor, latestChangeSeq, hasMore, nextBeforeId } = projection
  const capabilities = ref<ChatCapabilities | null>(null)
  const capabilitiesLoading = ref(false)
  const capabilitiesError = ref('')
  const initialLoading = ref(true)
  const initialError = ref('')
  const initialized = ref(false)
  const loadingOlder = ref(false)
  const olderError = ref('')
  const syncing = ref(false)
  const syncWarning = ref('')
  const refreshNotice = ref('')
  const lastSyncedAt = ref<Date | null>(null)
  const resetBlocked = ref(false)

  const connectionState = computed<'loading' | 'online' | 'interrupted'>(() => {
    if (!initialized.value || initialLoading.value) return 'loading'
    return syncWarning.value ? 'interrupted' : 'online'
  })

  let started = false
  let disposed = false
  let timer: number | undefined
  let noticeTimer: number | undefined
  let stateRevision = 0
  let failureCount = 0
  let resetStreak = 0
  let capabilityRequestId = 0
  let historyRequestId = 0
  let olderRequestId = 0
  let capabilityController: AbortController | undefined
  let historyController: AbortController | undefined
  let olderController: AbortController | undefined
  let syncController: AbortController | undefined
  let initializePromise: Promise<boolean> | null = null
  let syncPromise: Promise<void> | null = null
  let authRevalidationPromise: Promise<unknown> | null = null
  const mutationControllers = new Set<AbortController>()

  function visible() {
    return typeof document === 'undefined' || document.visibilityState !== 'hidden'
  }

  function clearTimer() {
    if (timer !== undefined) window.clearTimeout(timer)
    timer = undefined
  }

  function canPoll() {
    return started && !disposed && binding.active && !authorizationBlocked && !resetBlocked.value
      && initialized.value && generation.value !== null && visible()
  }

  function pausePolling() {
    clearTimer()
    // 只暂停增量同步。首次加载不依赖可见性，恢复时也不等待已取消的请求结束。
    syncController?.abort()
    syncController = undefined
    syncPromise = null
    syncing.value = false
  }

  function clearNoticeTimer() {
    if (noticeTimer !== undefined) window.clearTimeout(noticeTimer)
    noticeTimer = undefined
  }

  function jitter(delay: number) {
    return Math.max(50, Math.round(delay * (0.9 + random() * 0.2)))
  }

  function successDelay() {
    return jitter(pollIntervalMs)
  }

  function failureDelay() {
    const exponential = Math.min(maxBackoffMs, pollIntervalMs * (2 ** Math.min(failureCount, 6)))
    return Math.min(maxBackoffMs, jitter(exponential))
  }

  function schedule(delay = successDelay()) {
    clearTimer()
    if (!canPoll()) return
    timer = window.setTimeout(() => {
      timer = undefined
      void syncNow()
    }, delay)
  }

  function showRefreshNotice() {
    clearNoticeTimer()
    refreshNotice.value = '聊天记录已刷新'
    noticeTimer = window.setTimeout(() => {
      refreshNotice.value = ''
      noticeTimer = undefined
    }, 4_500)
  }

  function captureRequestContext(): ChatRequestContext {
    return {
      revision: stateRevision,
      generation: generation.value,
      admin: binding.admin,
      subjectKey: binding.subjectKey,
    }
  }

  function requestContextIsCurrent(context: ChatRequestContext) {
    return !disposed
      && context.revision === stateRevision
      && context.generation === generation.value
      && context.admin === binding.admin
      && context.subjectKey === binding.subjectKey
      && binding.active
      && !authorizationBlocked
  }

  async function loadCapabilities() {
    if (disposed || !binding.active || authorizationBlocked) return false
    const requestId = ++capabilityRequestId
    const context = captureRequestContext()
    capabilityController?.abort()
    const controller = new AbortController()
    capabilityController = controller
    capabilitiesLoading.value = true
    capabilitiesError.value = ''
    try {
      const result = await client.chatCapabilities(controller.signal)
      if (disposed || requestId !== capabilityRequestId || !binding.active || authorizationBlocked) return false
      capabilities.value = result
      return true
    } catch (error) {
      if (isAbortError(error)) return false
      if (handleSensitiveAuthError(error, context, false)) return false
      if (disposed || requestId !== capabilityRequestId || !binding.active || authorizationBlocked) return false
      capabilities.value = null
      capabilitiesError.value = chatErrorMessage(error, 'capabilities')
      return false
    } finally {
      if (requestId === capabilityRequestId) {
        capabilitiesLoading.value = false
        if (capabilityController === controller) capabilityController = undefined
      }
    }
  }

  async function loadLatestHistory(reason: 'initial' | 'reset' | 'manual' = 'initial') {
    if (disposed || !binding.active || authorizationBlocked) return false
    const requestId = ++historyRequestId
    const context = captureRequestContext()
    historyController?.abort()
    const controller = new AbortController()
    historyController = controller
    initialLoading.value = true
    initialError.value = ''
    try {
      const limit = capabilities.value?.historyDefaultLimit
      const result = await client.chatMessages(context.admin, { limit }, controller.signal)
      if (requestId !== historyRequestId || !requestContextIsCurrent(context)) return false
      if (!projection.applyHistory(result, context.admin, 'latest')) {
        await handleCursorReset()
        return false
      }
      initialized.value = true
      lastSyncedAt.value = new Date()
      syncWarning.value = ''
      if (reason === 'reset' || reason === 'manual') showRefreshNotice()
      return true
    } catch (error) {
      if (isAbortError(error)) return false
      if (handleSensitiveAuthError(error, context, context.admin)) return false
      if (requestId !== historyRequestId || !requestContextIsCurrent(context)) return false
      initialized.value = false
      initialError.value = chatErrorMessage(error, 'history')
      return false
    } finally {
      if (requestId === historyRequestId) {
        initialLoading.value = false
        if (historyController === controller) historyController = undefined
      }
    }
  }

  function invalidateProjectionState(clearCapabilities: boolean, blocked: boolean) {
    stateRevision += 1
    pausePolling()
    clearNoticeTimer()
    if (clearCapabilities) capabilityController?.abort()
    olderController?.abort()
    historyController?.abort()
    mutationControllers.forEach((controller) => controller.abort())
    mutationControllers.clear()
    if (clearCapabilities) capabilityController = undefined
    olderController = undefined
    historyController = undefined
    if (clearCapabilities) capabilityRequestId += 1
    olderRequestId += 1
    historyRequestId += 1
    initializePromise = null
    projection.reset()
    initialized.value = false
    initialLoading.value = false
    loadingOlder.value = false
    initialError.value = ''
    olderError.value = ''
    syncWarning.value = ''
    refreshNotice.value = ''
    lastSyncedAt.value = null
    resetBlocked.value = false
    authorizationBlocked = blocked
    if (clearCapabilities) {
      capabilities.value = null
      capabilitiesLoading.value = false
      capabilitiesError.value = ''
    }
  }

  function clearFeedAtomically() {
    invalidateProjectionState(false, false)
  }

  function clearForSubjectChange(blocked = false) {
    invalidateProjectionState(true, blocked)
    failureCount = 0
    resetStreak = 0
  }

  function triggerAuthRevalidation() {
    if (!options.revalidateAuth || authRevalidationPromise) return
    let result: Promise<unknown> | unknown
    try {
      result = options.revalidateAuth()
    } catch {
      return
    }
    const pending = Promise.resolve(result)
    authRevalidationPromise = pending
    void pending.catch(() => undefined).finally(() => {
      if (authRevalidationPromise === pending) authRevalidationPromise = null
    })
  }

  function handleSensitiveAuthError(error: unknown, context: ChatRequestContext, adminEndpoint: boolean) {
    if (!requestContextIsCurrent(context) || !(error instanceof ApiError)) return false
    const subjectChanged = error.status === 409 && error.code === 'session_subject_changed'
    const adminForbidden = adminEndpoint && context.admin && error.status === 403
    if (!subjectChanged && !adminForbidden) return false
    // 先同步销毁当前投影，再让 auth singleflight 完成可信身份重验。
    clearForSubjectChange(true)
    options.onProjectionInvalidated?.()
    if (adminForbidden) triggerAuthRevalidation()
    return true
  }

  async function replaceFromLatestHistory(reason: 'reset' | 'manual') {
    clearFeedAtomically()
    return loadLatestHistory(reason)
  }

  async function handleCursorReset() {
    if (resetStreak >= maxConsecutiveResets) {
      clearFeedAtomically()
      resetBlocked.value = true
      syncWarning.value = '聊天同步连续失效，已暂停自动重试。请重新加载聊天记录。'
      initialLoading.value = false
      initialError.value = '聊天记录连续刷新失败，请手动重新加载。'
      return false
    }
    resetStreak += 1
    const recovered = await replaceFromLatestHistory('reset')
    if (recovered && started) schedule()
    return recovered
  }

  async function initialize() {
    if (disposed || !binding.active || authorizationBlocked) return false
    if (initializePromise) return initializePromise
    const context = captureRequestContext()
    const pending = (async () => {
      if (!capabilities.value) await loadCapabilities()
      if (!requestContextIsCurrent(context)) return false
      const loaded = await loadLatestHistory('initial')
      if (loaded && started) schedule()
      return loaded
    })()
    initializePromise = pending
    void pending.finally(() => {
      if (initializePromise === pending) initializePromise = null
    })
    return pending
  }

  async function retryInitial() {
    if (disposed || !binding.active || authorizationBlocked) return false
    const context = captureRequestContext()
    if (!capabilities.value) await loadCapabilities()
    if (!requestContextIsCurrent(context)) return false
    const loaded = await loadLatestHistory('initial')
    if (loaded && started) schedule()
    return loaded
  }

  async function retryCapabilities() {
    if (disposed || !binding.active || authorizationBlocked) return false
    return loadCapabilities()
  }

  async function loadOlder() {
    if (disposed || loadingOlder.value || !initialized.value || !hasMore.value || nextBeforeId.value === null) return false
    const requestId = ++olderRequestId
    const context = captureRequestContext()
    const beforeId = nextBeforeId.value
    olderController?.abort()
    const controller = new AbortController()
    olderController = controller
    loadingOlder.value = true
    olderError.value = ''
    try {
      const limit = capabilities.value?.historyDefaultLimit
      const result = await client.chatMessages(context.admin, { beforeId, limit }, controller.signal)
      if (requestId !== olderRequestId || !requestContextIsCurrent(context)) return false
      if (!projection.applyHistory(result, context.admin, 'older')) {
        await handleCursorReset()
        return false
      }
      return true
    } catch (error) {
      if (isAbortError(error)) return false
      if (handleSensitiveAuthError(error, context, context.admin)) return false
      if (requestId !== olderRequestId || !requestContextIsCurrent(context)) return false
      if (error instanceof ApiError && error.code === 'chat_cursor_reset_required') {
        await handleCursorReset()
        return false
      }
      olderError.value = chatErrorMessage(error, 'history')
      return false
    } finally {
      if (requestId === olderRequestId) {
        loadingOlder.value = false
        if (olderController === controller) olderController = undefined
      }
    }
  }

  function pollIsCurrent(controller: AbortController, context: ChatRequestContext) {
    return syncController === controller && canPoll() && requestContextIsCurrent(context)
  }

  async function readChangePages(controller: AbortController, context: ChatRequestContext) {
    let pageHasMore = false
    for (let page = 0; page < maxChangePages; page += 1) {
      if (!pollIsCurrent(controller, context) || context.generation === null) return false
      const result = await client.chatChanges(context.admin, {
        afterSeq: cursor.value,
        generation: context.generation,
        limit: capabilities.value?.changesMaxLimit,
      }, controller.signal)
      if (!pollIsCurrent(controller, context)) return false
      projection.applyChanges(result, context.admin)
      lastSyncedAt.value = new Date()
      pageHasMore = Boolean(result.hasMore)
      if (!pageHasMore) return false
    }
    return pageHasMore
  }

  function syncNow() {
    clearTimer()
    if (!canPoll()) return Promise.resolve()
    if (syncPromise) return syncPromise

    const context = captureRequestContext()
    const controller = new AbortController()
    syncController = controller
    syncing.value = true
    let nextDelay: number | null = null
    let pending!: Promise<void>
    pending = (async () => {
      try {
        const continueImmediately = await readChangePages(controller, context)
        if (!pollIsCurrent(controller, context)) return
        failureCount = 0
        resetStreak = 0
        syncWarning.value = ''
        nextDelay = continueImmediately ? 50 : successDelay()
      } catch (error) {
        if (handleSensitiveAuthError(error, context, context.admin)) return
        if (!pollIsCurrent(controller, context)) return
        if (isAbortError(error)) {
          nextDelay = 0
          return
        }
        if (error instanceof ApiError && error.code === 'chat_cursor_reset_required') {
          const recovered = await handleCursorReset()
          if (recovered) {
            failureCount = 0
            nextDelay = successDelay()
          }
          return
        }
        failureCount += 1
        syncWarning.value = chatErrorMessage(error, 'sync')
        nextDelay = failureDelay()
      } finally {
        if (syncController === controller) syncController = undefined
        if (syncPromise === pending) {
          syncing.value = false
          syncPromise = null
          if (nextDelay !== null) schedule(nextDelay)
        }
      }
    })()
    syncPromise = pending
    return pending
  }

  async function reloadAfterSyncFailure() {
    if (disposed || !binding.active || authorizationBlocked) return false
    resetBlocked.value = false
    resetStreak = 0
    failureCount = 0
    syncWarning.value = ''
    const loaded = await replaceFromLatestHistory('manual')
    if (loaded && started) schedule()
    return loaded
  }

  async function withMutation<T extends ChatMutationResponse>(request: (signal: AbortSignal) => Promise<T>, adminEndpoint = false) {
    if (disposed || !binding.active || authorizationBlocked) {
      throw new ApiError('聊天会话尚未就绪。', 409, undefined, 'session_subject_changed')
    }
    const context = captureRequestContext()
    const controller = new AbortController()
    mutationControllers.add(controller)
    try {
      const result = await request(controller.signal)
      if (requestContextIsCurrent(context) && context.generation !== null) {
        projection.applyMutation(result, context.admin)
      }
      return normalizeChatMessage(result.message, context.admin)
    } catch (error) {
      if (handleSensitiveAuthError(error, context, adminEndpoint)) throw error
      if (requestContextIsCurrent(context) && error instanceof ApiError && error.code === 'chat_cursor_reset_required') {
        await handleCursorReset()
      }
      throw error
    } finally {
      mutationControllers.delete(controller)
    }
  }

  function send(body: string) {
    return withMutation((signal) => client.createChatMessage(body, signal))
  }

  function withdraw(id: number) {
    return withMutation((signal) => client.withdrawChatMessage(id, signal))
  }

  function remove(id: number) {
    return withMutation((signal) => client.deleteChatMessage(id, signal), true)
  }

  function validatedBatchIDs(ids: number[]) {
    if (ids.length < 1 || ids.length > 100
      || ids.some((id) => !Number.isSafeInteger(id) || id < 1)
      || new Set(ids).size !== ids.length) {
      throw new ApiError('批量删除请求无效。', 400, undefined, 'chat_batch_delete_request_invalid')
    }
    return [...ids]
  }

  async function batchDelete(ids: number[]) {
    if (disposed || !binding.active || authorizationBlocked || !binding.admin || generation.value === null) {
      throw new ApiError('聊天会话尚未就绪。', 409, undefined, 'session_subject_changed')
    }
    const requestedIDs = validatedBatchIDs(ids)
    const context = captureRequestContext()
    const controller = new AbortController()
    mutationControllers.add(controller)
    try {
      const result = await client.batchDeleteChatMessages(requestedIDs, controller.signal)
      if (!requestContextIsCurrent(context) || context.generation === null) return result
      projection.applyMutations(result.mutations, context.admin)
      return result
    } catch (error) {
      if (handleSensitiveAuthError(error, context, true)) throw error
      throw error
    } finally {
      mutationControllers.delete(controller)
    }
  }

  async function clearAll() {
    if (disposed || !binding.active || authorizationBlocked || !binding.admin || generation.value === null) {
      throw new ApiError('聊天会话尚未就绪。', 409, undefined, 'session_subject_changed')
    }
    const context = captureRequestContext()
    const expectedGeneration = context.generation as number
    const expectedLatestChangeSeq = latestChangeSeq.value
    const controller = new AbortController()
    mutationControllers.add(controller)
    try {
      const result = await client.clearChatMessages(expectedGeneration, expectedLatestChangeSeq, controller.signal)
      if (!requestContextIsCurrent(context)) return result
      const loaded = await replaceFromLatestHistory('manual')
      if (loaded && started) schedule()
      return result
    } catch (error) {
      if (handleSensitiveAuthError(error, context, true)) throw error
      const reloadConflict = requestContextIsCurrent(context)
        && error instanceof ApiError
        && error.code === 'chat_clear_conflict'
      if (reloadConflict) {
        const loaded = await replaceFromLatestHistory('manual')
        if (loaded && started) schedule()
        throw new ApiError('消息已更新，请重新确认清空。', 409, error.details, 'chat_clear_conflict')
      }
      throw error
    } finally {
      mutationControllers.delete(controller)
    }
  }

  async function rebind(nextBinding: ChatFeedBinding) {
    if (disposed) return false
    if (binding.subjectKey === nextBinding.subjectKey
      && binding.admin === nextBinding.admin
      && binding.active === nextBinding.active
      && !authorizationBlocked) {
      return initialized.value
    }

    // revision 提升和敏感投影清理必须发生在任何新主体请求之前。
    clearForSubjectChange(false)
    binding = { ...nextBinding }
    if (!binding.active) return false
    initialLoading.value = true
    if (!started) return false
    return initialize()
  }

  function onVisibilityChange() {
    if (!visible()) return pausePolling()
    if (!started || disposed || !binding.active || authorizationBlocked || resetBlocked.value) return
    if (initialized.value) void syncNow()
    else if (!initialLoading.value) void initialize()
  }

  function onWindowFocus() {
    if (canPoll()) void syncNow()
  }

  async function start() {
    if (started || disposed) return initialized.value
    started = true
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibilityChange)
    if (typeof window !== 'undefined') window.addEventListener('focus', onWindowFocus)
    if (!binding.active || authorizationBlocked) {
      initialLoading.value = false
      return false
    }
    return initialize()
  }

  function dispose() {
    if (disposed) return
    disposed = true
    started = false
    stateRevision += 1
    pausePolling()
    clearNoticeTimer()
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibilityChange)
    if (typeof window !== 'undefined') window.removeEventListener('focus', onWindowFocus)
    capabilityController?.abort()
    historyController?.abort()
    olderController?.abort()
    mutationControllers.forEach((controller) => controller.abort())
    mutationControllers.clear()
    initializePromise = null
    projection.reset()
  }

  return {
    messages: projection.messages,
    capabilities,
    capabilitiesLoading,
    capabilitiesError,
    initialLoading,
    initialError,
    initialized,
    loadingOlder,
    olderError,
    hasMore,
    nextBeforeId,
    generation,
    cursor,
    latestChangeSeq,
    selectedIds: projection.selectedIds,
    selectedCount: projection.selectedCount,
    selectionAtLimit: projection.selectionAtLimit,
    selectionError: projection.selectionError,
    syncing,
    syncWarning,
    refreshNotice,
    lastSyncedAt,
    resetBlocked,
    connectionState,
    start,
    dispose,
    retryInitial,
    retryCapabilities,
    loadOlder,
    syncNow,
    reloadAfterSyncFailure,
    rebind,
    send,
    withdraw,
    remove,
    toggleSelection: projection.toggleSelection,
    clearSelection: projection.clearSelection,
    batchDelete,
    clearAll,
  }
}
