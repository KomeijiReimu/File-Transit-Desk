import router from '@/router'
import {
  authenticationEpoch,
  currentSessionBinding,
  expireSessionOnce,
  invalidateSessionSubject,
} from '@/authEpoch'
import { recoverIdleSession, runSessionHeartbeat, sessionRecoveryAttempt } from '@/authRecovery'
import { recentSessionActivity } from '@/sessionActivity'
import { createTransferTransport } from '@/services/transferTransport'
import type {
  AccountLoginPayload,
  AccountPolicy,
  AccountUser,
  AccountUsersFilter,
  AccountUsersResponse,
  AdminLoginPayload,
  AuthOptions,
  AuditLog,
  AuditLogPage,
  ChatBatchDeleteResponse,
  ChatCapabilities,
  ChatChangesResponse,
  ChatClearResponse,
  ChatHistoryResponse,
  ChatMutationResponse,
  ChangePasswordPayload,
  CreateTokenPayload,
  CreateTokenResponse,
  CreateUserPayload,
  DirectoryInfo,
  DownloadLeaseResponse,
  FilePickerListResponse,
  FilePickerResolveResponse,
  FilePickerRoot,
  FilePickerSelection,
  ListFilesResponse,
  OfficePreview,
  PublicUploadLeaseRequest,
  PublicUploadLeaseResponse,
  ResourcePayload,
  RegisterPayload,
  RegisterResponse,
  SafeConfig,
  ShareOriginCandidate,
  TokenInfo,
  TransferRecord,
  UploadLeaseRequest,
  UploadLeaseResponse,
  UploadPolicyPayload,
  UpdateUserPayload,
  UploadLimits,
  UserInfo,
} from '@/types'

export class ApiError extends Error {
  status: number
  details?: unknown
  code?: string
  retryAfter?: number
  aborted: boolean

  constructor(message: string, status: number, details?: unknown, code?: string, retryAfter?: number) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.details = details
    this.code = code
    this.retryAfter = retryAfter
    this.aborted = Boolean(details && typeof details === 'object' && 'aborted' in details && (details as { aborted?: boolean }).aborted)
  }
}

// suppressAuthRedirect 用于心跳、会话恢复和公开页，避免后台探测接口把用户强制跳走。
type ApiRequestInit = RequestInit & {
  suppressAuthRedirect?: boolean
  sessionRecovery?: boolean
  expectedSessionBinding?: string
  deferSessionSubjectChange?: boolean
}

type HeaderReader = Pick<Headers, 'get'>
const SESSION_BINDING_HEADER = 'X-Session-Binding'

function safeServerMessage(value: unknown) {
  if (typeof value !== 'string' && typeof value !== 'number') return ''
  const message = String(value).trim()
  if (!message || /<!doctype\s+html|<html\b|<\/?[a-z][^>]*>/i.test(message)) return ''
  return message
}

function parseRetryAfter(headers: HeaderReader) {
  const value = headers.get('Retry-After')?.trim()
  if (!value) return undefined
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    const seconds = Number(value)
    return Number.isFinite(seconds) ? Math.max(0, Math.ceil(seconds)) : undefined
  }
  const timestamp = Date.parse(value)
  if (!Number.isFinite(timestamp)) return undefined
  return Math.max(0, Math.ceil((timestamp - Date.now()) / 1000))
}

export function parseErrorPayload(status: number, headers: HeaderReader, body?: unknown, text = '') {
  const record = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : undefined
  const plainText = typeof body === 'string' ? safeServerMessage(body) : body == null ? safeServerMessage(text) : ''
  const serverMessage = safeServerMessage(record?.message) || safeServerMessage(record?.error) || plainText
  const defaults: Record<string, string> = {
    'Bad Request': '请求内容有误，请检查后重试。',
    Unauthorized: '请先登录。',
    Forbidden: '没有权限执行此操作。',
    'Not Found': '请求的内容不存在。',
    'Method Not Allowed': '不支持此操作。',
    'Request Timeout': '请求超时，请重试。',
    Conflict: '当前状态已变化，请刷新后重试。',
    'Request Entity Too Large': '请求内容超过服务允许的大小。',
    'Requested Range Not Satisfiable': '请求的下载范围无效，请重新获取下载链接。',
    'Too Many Requests': '操作过于频繁，请稍后重试。',
    'Internal Server Error': '服务处理失败，请稍后重试。',
    'Bad Gateway': '服务暂时不可用，请稍后重试。',
    'Service Unavailable': '服务暂时不可用，请稍后重试。',
    'Gateway Timeout': '服务响应超时，请稍后重试。',
  }
  const message = Object.prototype.hasOwnProperty.call(defaults, serverMessage) ? defaults[serverMessage]! : serverMessage || `请求失败（${status}）`
  const code = safeServerMessage(record?.code) || undefined
  return {
    message,
    code,
    retryAfter: parseRetryAfter(headers),
    details: body,
  }
}

function handleAuthExpired(status: number, suppressAuthRedirect: boolean, requestEpoch: number) {
  if (suppressAuthRedirect || status !== 401 || !expireSessionOnce(requestEpoch)) return
  // 本地认证状态已同步清理；公开页和登录页只跳过导航，不能吞掉清理。
  if (router.currentRoute.value.meta?.public === true || router.currentRoute.value.name === 'login') return
  void router.replace({ name: 'login', query: { redirect: router.currentRoute.value.fullPath } })
}

function responsePayload(contentType: string, text: string) {
  const trimmed = text.trim()
  const looksLikeJson = contentType.includes('application/json') || contentType.includes('+json') || trimmed.startsWith('{') || trimmed.startsWith('[')
  return looksLikeJson && text ? safeJSON(text) : text
}

function apiError(status: number, headers: HeaderReader, payload: unknown, text: string) {
  const parsed = parseErrorPayload(status, headers, payload, text)
  return new ApiError(parsed.message, status, parsed.details, parsed.code, parsed.retryAfter)
}

function responseSessionBinding(error: ApiError) {
  if (!error.details || typeof error.details !== 'object' || Array.isArray(error.details)) return undefined
  const value = (error.details as Record<string, unknown>).sessionBinding
  if (typeof value !== 'string') return undefined
  const binding = value.trim()
  return binding && binding.length <= 128 ? binding : undefined
}

function sessionSubjectChangedError(details?: unknown) {
  return new ApiError('登录身份已变化，本次操作未执行。', 409, details, 'session_subject_changed')
}

// The server returned success, but the response belongs to an earlier session.
function staleResponseError(method = 'GET') {
  const message = /^(GET|HEAD)$/i.test(method)
    ? '登录状态已变化，请刷新页面。'
    : '登录状态已变化，请先核对操作结果。'
  return new ApiError(message, 409, { stale: true }, 'session_subject_changed')
}

function sessionBindingRequiredError() {
  return new ApiError('正在确认登录状态，请稍后重试。', 409, { bindingRequired: true }, 'session_binding_required')
}

function signalSessionSubjectChange(requestEpoch: number, requestBinding: string | undefined) {
  invalidateSessionSubject(requestEpoch, requestBinding, 'session_subject_changed')
}

async function parseResponse<T>(response: Response): Promise<T> {
  const contentType = response.headers.get('content-type') || ''
  let text: string
  try {
    text = await response.text()
  } catch {
    throw new ApiError('服务器响应中断，请重试。', response.ok ? 0 : response.status, undefined, 'response_incomplete')
  }
  const payload = responsePayload(contentType, text)

  if (!response.ok) {
    throw apiError(response.status, response.headers, payload, text)
  }

  return (payload ?? {}) as T
}

async function request<T>(url: string, options: ApiRequestInit = {}): Promise<T> {
  const {
    suppressAuthRedirect = false,
    sessionRecovery = true,
    expectedSessionBinding,
    deferSessionSubjectChange = false,
    ...fetchOptions
  } = options
  const headers = new Headers(fetchOptions.headers)
  const isFormData = fetchOptions.body instanceof FormData
  if (!isFormData && fetchOptions.body && !headers.has('Content-Type')) {
    // multipart 让浏览器自动补 boundary；其他有 body 的请求默认按 JSON 发送。
    headers.set('Content-Type', 'application/json')
  }

  const capabilityPath = /^(?:\/t\/|\/api\/files\/(?:download|upload(?:-raw)?)-by-lease(?:[/?]|$))/.test(url)
  const bearerAuth = /^Bearer\s+/i.test(headers.get('Authorization') || '')
  const capabilityAuth = capabilityPath || bearerAuth || fetchOptions.credentials === 'omit'
  const identityBootstrapPath = /^\/api\/auth\/(?:options|visit|register|account-login|login|admin-login|me)(?:[/?]|$)/.test(url)
  const localSessionBinding = currentSessionBinding()?.trim() || undefined
  const requestBinding = expectedSessionBinding?.trim() || localSessionBinding
  const requestBindingTracksLocalSubject = localSessionBinding !== undefined && requestBinding === localSessionBinding
  const cookieProtectedRequest = !capabilityAuth && !identityBootstrapPath
  if (cookieProtectedRequest && requestBinding === undefined) {
    // Do not fetch, recover idle state, expire auth, or replay under an unknown
    // Cookie subject. Existing auth/route revalidation owns restoring a binding.
    throw sessionBindingRequiredError()
  }
  const subjectBoundRequest = cookieProtectedRequest
  if (subjectBoundRequest) headers.set(SESSION_BINDING_HEADER, requestBinding as string)
  else headers.delete(SESSION_BINDING_HEADER)
  const suppressAuthExpiry = suppressAuthRedirect || capabilityAuth
  const canRecoverSession = sessionRecovery && !capabilityAuth
  const requestEpoch = authenticationEpoch()
  const activityPermit = recentSessionActivity()
  const observedRecoveryAttempt = sessionRecoveryAttempt()

  const execute = async () => {
    try {
      return await parseResponse<T>(await fetch(url, {
        credentials: 'include',
        // Keep Origin on same-site writes behind the bundled no-referrer proxy,
        // while never including a share path or its token in the Referer.
        referrerPolicy: 'strict-origin',
        ...fetchOptions,
        headers,
      }))
    } catch (err) {
      if (err instanceof ApiError) throw err
      if (err instanceof DOMException && err.name === 'AbortError') throw new ApiError('请求已取消。', 0, { aborted: true })
      throw new ApiError('无法连接服务器，请检查网络后重试。', 0, err)
    }
  }

  try {
    const value = await execute()
    if (subjectBoundRequest && (authenticationEpoch() !== requestEpoch || requestBindingTracksLocalSubject && currentSessionBinding() !== requestBinding)) {
      throw staleResponseError(fetchOptions.method)
    }
    return value
  } catch (err) {
    if (!(err instanceof ApiError)) throw err
    if (!capabilityAuth && !deferSessionSubjectChange && err.status === 409 && err.code === 'session_subject_changed') {
      signalSessionSubjectChange(requestEpoch, requestBinding)
      throw err
    }
    if (canRecoverSession && err.status === 401 && err.code === 'session_idle_recoverable') {
      const recoverableBinding = responseSessionBinding(err)
      if (requestBinding !== undefined && recoverableBinding !== requestBinding) {
        signalSessionSubjectChange(requestEpoch, requestBinding)
        throw sessionSubjectChangedError(err.details)
      }
      // /me is a non-business identity probe and may bootstrap the binding on
      // cold start. Ordinary protected calls never adopt a binding from a 401.
      const recoveryBinding = requestBinding ?? (identityBootstrapPath ? recoverableBinding : undefined)
      const recovery = await recoverIdleSession(
        {
          authEpoch: requestEpoch,
          observedAttempt: observedRecoveryAttempt,
          sessionBinding: recoveryBinding,
          activityGeneration: activityPermit?.generation,
          activityRecordedAt: activityPermit?.recordedAt,
        },
        () => heartbeatRequest(recoveryBinding),
      )
      if ('subjectChanged' in recovery) {
        signalSessionSubjectChange(requestEpoch, requestBinding)
        throw sessionSubjectChangedError(err.details)
      }
      if ('stale' in recovery || authenticationEpoch() !== requestEpoch) {
        if (requestBinding !== undefined) throw sessionSubjectChangedError({ stale: true })
        throw err
      }
      if ('denied' in recovery) {
        handleAuthExpired(401, suppressAuthExpiry, requestEpoch)
        throw err
      }
      if (!recovery.recovered) {
        // 网络、超时和 5xx 都不是明确的登录失效；只有 heartbeat 的 401 才过期。
        if (recovery.authFailure) handleAuthExpired(401, suppressAuthExpiry, requestEpoch)
        throw recovery.error
      }
      try {
        // 同一个业务请求只重放一次；认证 epoch 改变后严禁在新主体下重放。
        if (authenticationEpoch() !== requestEpoch || requestBindingTracksLocalSubject && currentSessionBinding() !== requestBinding) {
          throw sessionSubjectChangedError({ stale: true })
        }
        const value = await execute()
        if (authenticationEpoch() !== requestEpoch || requestBindingTracksLocalSubject && currentSessionBinding() !== requestBinding) {
          throw staleResponseError(fetchOptions.method)
        }
        return value
      } catch (retryError) {
        if (retryError instanceof ApiError && retryError.status === 409 && retryError.code === 'session_subject_changed') {
          signalSessionSubjectChange(requestEpoch, requestBinding)
          throw retryError
        }
        if (retryError instanceof ApiError && retryError.status === 401) {
          handleAuthExpired(401, suppressAuthExpiry, requestEpoch)
        }
        throw retryError
      }
    }
    handleAuthExpired(err.status, suppressAuthExpiry, requestEpoch)
    throw err
  }
}

const HEARTBEAT_TIMEOUT_MS = 9_000

async function heartbeatRequest(expectedSessionBinding?: string) {
  const controller = new AbortController()
  const timeout = globalThis.setTimeout(() => controller.abort(), HEARTBEAT_TIMEOUT_MS)
  try {
    return await request<{ ok: boolean; idleExpiresAt?: string; sessionBinding?: string }>('/api/auth/heartbeat', {
      method: 'POST',
      signal: controller.signal,
      suppressAuthRedirect: true,
      sessionRecovery: false,
      expectedSessionBinding,
      deferSessionSubjectChange: true,
    })
  } finally {
    globalThis.clearTimeout(timeout)
  }
}

async function heartbeat() {
  const requestEpoch = authenticationEpoch()
  const requestBinding = currentSessionBinding()
  const activityPermit = recentSessionActivity()
  const result = await runSessionHeartbeat(
    {
      authEpoch: requestEpoch,
      observedAttempt: sessionRecoveryAttempt(),
      sessionBinding: requestBinding,
      activityGeneration: activityPermit?.generation,
      activityRecordedAt: activityPermit?.recordedAt,
    },
    () => heartbeatRequest(requestBinding),
  )
  if (result.recovered) return result.value
  if ('subjectChanged' in result) {
    signalSessionSubjectChange(requestEpoch, requestBinding)
    throw sessionSubjectChangedError()
  }
  if ('error' in result) throw result.error
  if ('denied' in result) {
    throw new ApiError('页面已闲置，请返回页面继续操作。', 0, { denied: true }, 'session_activity_required')
  }
  throw sessionSubjectChangedError({ stale: true })
}

async function publicRequest<T>(url: string, options: ApiRequestInit = {}): Promise<T> {
  return request<T>(url, {
    ...options,
    credentials: 'omit',
    suppressAuthRedirect: true,
    sessionRecovery: false,
  })
}

function createPublicUploadLease(token: string, payload: PublicUploadLeaseRequest) {
  return publicRequest<PublicUploadLeaseResponse>(`/t/${encodeURIComponent(token)}/upload-lease`, {
    method: 'POST', body: JSON.stringify(payload),
  })
}

function safeJSON(text: string) {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

const query = (params: Record<string, string | number | undefined>) => {
  // 忽略空值，避免 path='' 这类根路径被序列化成多余查询参数。
  const search = new URLSearchParams()
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== '') search.set(key, String(value))
  })
  const text = search.toString()
  return text ? `?${text}` : ''
}

function chatBatchDeleteIDs(ids: number[]) {
  if (ids.length < 1 || ids.length > 100
    || ids.some((id) => !Number.isSafeInteger(id) || id < 1)
    || new Set(ids).size !== ids.length) {
    throw new ApiError('批量删除请求无效。', 400, undefined, 'chat_batch_delete_request_invalid')
  }
  return ids
}

export interface AuditFilter {
  limit?: number
  page?: number
  pageSize?: number
  action?: string
  status?: string
  keyword?: string
}

export const api = {
  authOptions: () => request<AuthOptions>('/api/auth/options', { suppressAuthRedirect: true, sessionRecovery: false }),
  visit: (password?: string) =>
    request<UserInfo>('/api/auth/visit', {
      method: 'POST',
      body: JSON.stringify({ password }),
      credentials: 'same-origin',
      mode: 'same-origin',
      suppressAuthRedirect: true,
      sessionRecovery: false,
    }),
  register: (payload: RegisterPayload) =>
    request<RegisterResponse>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(payload),
      suppressAuthRedirect: true,
      sessionRecovery: false,
    }),
  accountLogin: (payload: AccountLoginPayload) =>
    request<UserInfo>('/api/auth/account-login', {
      method: 'POST',
      body: JSON.stringify(payload),
      suppressAuthRedirect: true,
      sessionRecovery: false,
    }),
  changePassword: (payload: ChangePasswordPayload) =>
    request<{ ok: boolean }>('/api/auth/change-password', { method: 'POST', body: JSON.stringify(payload) }),
  login: (totp: string) =>
    request<UserInfo>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ totp, code: totp }),
      suppressAuthRedirect: true,
      sessionRecovery: false,
    }),
  adminLogin: (payload: AdminLoginPayload) =>
    request<UserInfo>('/api/auth/admin-login', {
      method: 'POST',
      body: JSON.stringify(payload),
      suppressAuthRedirect: true,
      sessionRecovery: false,
    }),
  me: () => request<UserInfo>('/api/auth/me', { suppressAuthRedirect: true }),
  heartbeat,
  logout: () => request<{ ok: boolean }>('/api/auth/logout', {
    method: 'POST',
    suppressAuthRedirect: true,
    sessionRecovery: false,
  }),
  dirs: () => request<DirectoryInfo[]>('/api/dirs'),
  watchDirs: (revision: string, signal: AbortSignal) =>
    request<{ revision: string; dirs?: DirectoryInfo[] }>(`/api/dirs?watch=1&since=${encodeURIComponent(revision)}`, {
      signal, cache: 'no-store', sessionRecovery: false,
    }),
  uploadLimits: () => request<UploadLimits>('/api/upload-policy'),
  listFiles: (dirId: string, path = '', page = 1, pageSize = 100) =>
    request<ListFilesResponse>(`/api/files/list${query({ dirId, path, page, pageSize })}`),
  thumbnail: (dirId: string, path: string, resourceVersion: string, signal: AbortSignal) =>
    request<{ jpeg: string }>(`/api/files/preview${query({ dirId, path, resourceVersion, kind: 'thumbnail' })}`, {
      signal, cache: 'no-store', redirect: 'error', sessionRecovery: false,
    }),
  previewDocument: (dirId: string, path: string, resourceVersion: string, signal: AbortSignal) =>
    request<OfficePreview>(`/api/files/preview${query({ dirId, path, resourceVersion, kind: 'document' })}`, {
      signal, cache: 'no-store', redirect: 'error',
    }),
  createUploadLease: (payload: UploadLeaseRequest) =>
    request<UploadLeaseResponse>('/api/files/upload-lease', { method: 'POST', body: JSON.stringify(payload) }),
  ...createTransferTransport({ ApiError, responsePayload, apiError, publicRequest, publicLease: createPublicUploadLease }),
  createDownloadLease: (dirId: string, path: string, resourceVersion?: string) =>
    request<DownloadLeaseResponse>('/api/files/download-lease', {
      method: 'POST',
      body: JSON.stringify({ dirId, path, resourceVersion }),
    }),
  tokens: () => request<TokenInfo[]>('/api/tokens'),
  shareOrigins: (currentOrigin: string) => request<ShareOriginCandidate[]>(`/api/share-origins${query({ currentOrigin })}`),
  createToken: (payload: CreateTokenPayload) =>
    request<CreateTokenResponse>('/api/tokens', { method: 'POST', body: JSON.stringify(payload) }),
  revokeToken: (id: string | number) =>
    request<{ ok: boolean }>(`/api/tokens/${encodeURIComponent(String(id))}/revoke`, { method: 'POST' }),
  deleteToken: (id: string | number) =>
    request<{ ok: boolean }>(`/api/tokens/${encodeURIComponent(String(id))}`, { method: 'DELETE' }),
  auditLogs: (filter: AuditFilter = {}) =>
    request<AuditLog[]>(`/api/audit/logs${query({ limit: filter.limit, action: filter.action, status: filter.status, keyword: filter.keyword })}`),
  auditLogPage: (filter: AuditFilter = {}, signal?: AbortSignal) =>
    request<AuditLogPage>(`/api/audit/logs${query({ page: filter.page, pageSize: filter.pageSize, action: filter.action, status: filter.status, keyword: filter.keyword })}`, { signal }),
  chatCapabilities: (signal?: AbortSignal) =>
    request<ChatCapabilities>('/api/chat/capabilities', { signal }),
  chatMessages: (admin: boolean, params: { beforeId?: number; limit?: number } = {}, signal?: AbortSignal) =>
    request<ChatHistoryResponse>(`${admin ? '/api/admin/chat/messages' : '/api/chat/messages'}${query(params)}`, { signal }),
  chatChanges: (admin: boolean, params: { afterSeq: number; generation: number; limit?: number }, signal?: AbortSignal) =>
    request<ChatChangesResponse>(`${admin ? '/api/admin/chat/changes' : '/api/chat/changes'}${query(params)}`, { signal }),
  createChatMessage: (body: string, signal?: AbortSignal) =>
    request<ChatMutationResponse>('/api/chat/messages', { method: 'POST', body: JSON.stringify({ body }), signal }),
  withdrawChatMessage: (id: number, signal?: AbortSignal) =>
    request<ChatMutationResponse>(`/api/chat/messages/${encodeURIComponent(String(id))}/withdraw`, { method: 'POST', signal }),
  deleteChatMessage: (id: number, signal?: AbortSignal) =>
    request<ChatMutationResponse>(`/api/admin/chat/messages/${encodeURIComponent(String(id))}`, { method: 'DELETE', signal }),
  batchDeleteChatMessages: (ids: number[], signal?: AbortSignal) =>
    request<ChatBatchDeleteResponse>('/api/admin/chat/messages/batch-delete', {
      method: 'POST',
      body: JSON.stringify({ ids: chatBatchDeleteIDs(ids) }),
      signal,
    }),
  clearChatMessages: (expectedGeneration: number, expectedLatestChangeSeq: number, signal?: AbortSignal) =>
    request<ChatClearResponse>('/api/admin/chat/messages/clear', {
      method: 'POST',
      body: JSON.stringify({
        confirm: 'CLEAR_ALL_MESSAGES',
        expectedGeneration,
        expectedLatestChangeSeq,
      }),
      signal,
    }),
  activeTransfers: () => request<{ transfers: TransferRecord[] }>('/api/transfers/active'),
  cancelTransfer: (id: string) => request<{ ok: boolean }>(`/api/transfers/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),
  safeConfig: () => request<SafeConfig>('/api/config'),
  users: (filter: AccountUsersFilter = {}, signal?: AbortSignal) =>
    request<AccountUsersResponse>(`/api/admin/users${query({ query: filter.query, status: filter.status, page: filter.page, pageSize: filter.pageSize })}`, { signal }),
  createUser: (payload: CreateUserPayload) =>
    request<AccountUser>('/api/admin/users', { method: 'POST', body: JSON.stringify(payload) }),
  updateUser: (id: number, payload: UpdateUserPayload) =>
    request<AccountUser>(`/api/admin/users/${encodeURIComponent(String(id))}`, { method: 'PUT', body: JSON.stringify(payload) }),
  resetUserPassword: (id: number, password: string) =>
    request<{ ok: boolean }>(`/api/admin/users/${encodeURIComponent(String(id))}/reset-password`, { method: 'POST', body: JSON.stringify({ password }) }),
  deleteUser: (id: number) =>
    request<{ ok: boolean }>(`/api/admin/users/${encodeURIComponent(String(id))}`, { method: 'DELETE' }),
  updateAccountPolicy: (payload: AccountPolicy) =>
    request<AccountPolicy>('/api/config/accounts', { method: 'PUT', body: JSON.stringify(payload) }),
  updateUploadPolicy: (payload: UploadPolicyPayload) =>
    request<UploadPolicyPayload>('/api/config/upload-policy', { method: 'PUT', body: JSON.stringify(payload) }),
  filePickerRoots: () => request<FilePickerRoot[]>('/api/config/file-picker/roots'),
  resolveFilePickerAddress: (path: string) =>
    request<FilePickerResolveResponse>('/api/config/file-picker/resolve', { method: 'POST', body: JSON.stringify({ path }) }),
  filePickerList: (rootId: string, path = '', page = 1, pageSize = 100, sort = 'name', order = 'asc') =>
    request<FilePickerListResponse>(`/api/config/file-picker/list${query({ rootId, path, page, pageSize, sort, order })}`),
  validateFilePickerSelection: (rootId: string, path: string, expectedType: 'file' | 'directory') =>
    request<FilePickerSelection>('/api/config/file-picker/validate', {
      method: 'POST',
      body: JSON.stringify({ rootId, path, expectedType }),
    }),
  createResource: (payload: ResourcePayload) =>
    request<DirectoryInfo>('/api/config/resources', { method: 'POST', body: JSON.stringify(payload) }),
  updateResource: (id: string, payload: ResourcePayload) =>
    request<DirectoryInfo>(`/api/config/resources/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(payload) }),
  deleteResource: (id: string, resourceVersion?: string) =>
    request<{ ok: boolean }>(`/api/config/resources/${encodeURIComponent(id)}${query({ resourceVersion })}`, { method: 'DELETE' }),
  // 公开分享接口不带登录态要求，全部依赖 token 或下载票据授权。
  publicTokenInfo: (token: string) =>
    publicRequest<TokenInfo>(`/t/${encodeURIComponent(token)}/info`),
  createPublicUploadLease,
  createPublicDownloadLease: (token: string) =>
    publicRequest<DownloadLeaseResponse>(`/t/${encodeURIComponent(token)}/download-lease`, { method: 'POST' }),
}
