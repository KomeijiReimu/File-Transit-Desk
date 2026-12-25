import { computed, ref } from 'vue'
import { ApiError } from '@/api'
import type { ChatChangesResponse, ChatHistoryResponse, ChatMessage, ChatMutationResponse } from '@/types'

export function normalizeChatMessage(message: ChatMessage, admin: boolean): ChatMessage {
  const status = message.status
  const body = status === 'deleted' || (!admin && status === 'withdrawn')
    ? null
    : typeof message.body === 'string' ? message.body : null
  return {
    id: message.id,
    authorTag: message.authorTag,
    role: message.role,
    body,
    status,
    isMine: Boolean(message.isMine),
    createdAt: message.createdAt,
    withdrawnAt: message.withdrawnAt || null,
    deletedAt: message.deletedAt || null,
    canWithdraw: status === 'active' && Boolean(message.canWithdraw),
    withdrawUntil: status === 'active' ? message.withdrawUntil || null : null,
    sourceIP: typeof message.sourceIP === 'string' ? message.sourceIP : '',
  }
}

export type ChatProjectionSource = 'mutation' | 'history' | 'changes'

export interface ChatMessageWatermark {
  generation: number
  seq: number
  source: ChatProjectionSource
  priority: number
}

const CHAT_PROJECTION_PRIORITY: Record<ChatProjectionSource, number> = {
  mutation: 0,
  history: 1,
  changes: 2,
}

function serviceSeqValid(value: number) {
  return Number.isSafeInteger(value) && value >= 0
}

export function chatWatermarkIsNewer(current: ChatMessageWatermark, incoming: ChatMessageWatermark) {
  if (current.generation !== incoming.generation) return false
  if (current.seq !== incoming.seq) return incoming.seq > current.seq
  return incoming.priority > current.priority
}

function validatedChangePage(result: ChatChangesResponse, generation: number | null, pageCursor: number) {
  if (generation === null
    || result.generation !== generation
    || !serviceSeqValid(result.nextAfterSeq)
    || !serviceSeqValid(result.latestChangeSeq)
    || result.nextAfterSeq < pageCursor
    || result.nextAfterSeq > result.latestChangeSeq
    || (result.hasMore && result.nextAfterSeq === pageCursor)) {
    throw new ApiError('聊天同步游标已失效。', 409, undefined, 'chat_cursor_reset_required')
  }
  const ordered = [...(result.changes || [])].sort((left, right) => left.seq - right.seq)
  if (ordered.some((change, index) => !serviceSeqValid(change.seq)
    || change.seq <= pageCursor
    || change.seq > result.nextAfterSeq
    || (index > 0 && change.seq <= (ordered[index - 1]?.seq || 0)))) {
    throw new ApiError('聊天同步变更页无效。', 409, undefined, 'chat_cursor_reset_required')
  }
  return ordered
}

// 每个 feed 独占投影。调用方先校验请求所属身份和 revision，再提交响应。
export function createChatProjection(canSelect: () => boolean) {
  const messages = ref<ChatMessage[]>([])
  const messageWatermarks = new Map<number, ChatMessageWatermark>()
  const hasMore = ref(false)
  const nextBeforeId = ref<number | null>(null)
  const generation = ref<number | null>(null)
  const cursor = ref(0)
  const latestChangeSeq = ref(0)
  const selectedIds = ref<number[]>([])
  const selectionError = ref('')
  const selectedCount = computed(() => selectedIds.value.length)
  const selectionAtLimit = computed(() => selectedIds.value.length >= 100)

  function clearSelection() {
    selectedIds.value = []
    selectionError.value = ''
  }

  function toggleSelection(id: number, selected: boolean) {
    selectionError.value = ''
    if (!canSelect()) return false
    const message = messages.value.find((item) => item.id === id)
    if (!message || message.status === 'deleted') return false
    const current = new Set(selectedIds.value)
    if (!selected) {
      current.delete(id)
    } else {
      if (current.has(id)) return true
      if (current.size >= 100) {
        selectionError.value = '最多选择 100 条消息。'
        return false
      }
      current.add(id)
    }
    selectedIds.value = [...current]
    return true
  }

  function reset() {
    messages.value = []
    messageWatermarks.clear()
    nextBeforeId.value = null
    hasMore.value = false
    generation.value = null
    cursor.value = 0
    latestChangeSeq.value = 0
    clearSelection()
  }

  function merge(incoming: { message: ChatMessage; seq: number }[], source: ChatProjectionSource, admin: boolean) {
    const currentGeneration = generation.value
    if (currentGeneration === null || !incoming.length) return
    const byId = new Map(messages.value.map((message) => [message.id, message]))
    let changed = false
    for (const { message, seq } of incoming) {
      const watermark = { generation: currentGeneration, seq, source, priority: CHAT_PROJECTION_PRIORITY[source] }
      const current = messageWatermarks.get(message.id)
      if (current && !chatWatermarkIsNewer(current, watermark)) continue
      // 整体替换，避免保留旧正文或投影专属字段。
      byId.set(message.id, normalizeChatMessage(message, admin))
      messageWatermarks.set(message.id, watermark)
      changed = true
    }
    if (!changed) return
    messages.value = [...byId.values()].sort((left, right) => left.id - right.id)
    if (!admin) return clearSelection()
    const next = selectedIds.value.filter((id) => byId.get(id)?.status !== 'deleted')
    if (next.length !== selectedIds.value.length) selectedIds.value = next
    if (!selectionAtLimit.value) selectionError.value = ''
  }

  function applyHistory(result: ChatHistoryResponse, admin: boolean, kind: 'latest' | 'older') {
    if (kind === 'older' && (generation.value === null || result.generation !== generation.value)) return false
    if (!Number.isSafeInteger(result.generation) || result.generation < 1) {
      throw new ApiError('聊天记录已过期，请重新加载。', 400, undefined, 'chat_generation_invalid')
    }
    if (!serviceSeqValid(result.latestChangeSeq)) {
      throw new ApiError('无法同步聊天记录，请重新加载。', 409, undefined, 'chat_cursor_reset_required')
    }
    if (generation.value !== null && result.generation !== generation.value) return false
    // 只有初始或 reset 后的最新快照建立全局游标。
    if (generation.value === null) {
      generation.value = result.generation
      cursor.value = result.latestChangeSeq
    }
    merge((result.messages || []).map((message) => ({ message, seq: result.latestChangeSeq })), 'history', admin)
    latestChangeSeq.value = Math.max(latestChangeSeq.value, result.latestChangeSeq)
    nextBeforeId.value = result.nextBeforeId ?? null
    hasMore.value = Boolean(result.hasMore)
    return true
  }

  function applyChanges(result: ChatChangesResponse, admin: boolean) {
    const ordered = validatedChangePage(result, generation.value, cursor.value)
    merge(ordered, 'changes', admin)
    // 只接受服务端分页返回的 nextAfterSeq，不能用单条 change.seq 推进游标。
    cursor.value = result.nextAfterSeq
    latestChangeSeq.value = Math.max(latestChangeSeq.value, result.latestChangeSeq)
  }

  function applyMutations(mutations: ChatMutationResponse[], admin: boolean) {
    if (!Array.isArray(mutations) || mutations.some((mutation) => !serviceSeqValid(mutation.eventSeq))) {
      throw new ApiError('批量删除响应无效。', 409, undefined, 'chat_state_conflict')
    }
    merge(mutations.map(({ message, eventSeq }) => ({ message, seq: eventSeq })), 'mutation', admin)
    // eventSeq 更新清空操作的 CAS 水位，但不推进 changes 游标。
    for (const mutation of mutations) latestChangeSeq.value = Math.max(latestChangeSeq.value, mutation.eventSeq)
  }

  function applyMutation(result: ChatMutationResponse, admin: boolean) {
    if (serviceSeqValid(result.eventSeq)) applyMutations([result], admin)
  }

  return {
    messages, hasMore, nextBeforeId, generation, cursor, latestChangeSeq,
    selectedIds, selectedCount, selectionAtLimit, selectionError, toggleSelection, clearSelection,
    reset, applyHistory, applyChanges, applyMutation, applyMutations,
  }
}
