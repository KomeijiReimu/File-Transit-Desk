import type { AccountAccess } from '@/types'

export type Mode = 'quick' | 'server'
export type Access = 'open' | 'password' | 'accounts'

export interface Resource {
  accountAccess?: AccountAccess
  id: string
  name: string
  type: 'directory' | 'file'
  path: string
  allowDownload: boolean
  allowUpload: boolean
  disabled?: boolean
}

export interface Settings {
  revision?: string
  mode: Mode
  access: Access
  autoHost: boolean
  uploadMaxMB: number
  uploadMaxFileMB: number
  host: string
  port: number
  username: string
  registrationEnabled?: boolean
  registrationApprovalRequired?: boolean
  remoteAdmin?: boolean
  visitorChat?: boolean
  totpEnabled?: boolean
  totpConfigured?: boolean
  resources: Resource[]
}

export interface SaveRequest extends Settings {
  dropId?: string
  accessPassword?: string
  password?: string
  guestPassword?: string
  disableGuest?: boolean
  totpSecret?: string
  totpCode?: string
}

export interface TotpSetup {
  secret: string
  uri: string
}

export interface SaveResult {
  ok: boolean
  added?: Array<{ inputPath: string; path: string; id: string }>
}

export interface HostState {
  managementId: string
  settings: Settings
  running: boolean
  stopping: boolean
  exiting?: boolean
  waitingForTransfers?: boolean
  addresses: string[]
  interfaces: string[]
  inbox: string
  error?: string
  active: number
  adminConfigured: boolean
  guestEnabled: boolean
}

export interface StorageInfo {
  root: string
  portable: string
  system: string
  existing: boolean
  problem?: string
  fixed: boolean
}

export interface InboxItem {
  name: string
  size: number
  modifiedAt: string
}

export interface HostAccount {
  id: number
  accessKey?: string
  username: string
  displayName: string
  status: string
  createdAt: string
  updatedAt: string
}

export interface AccountList {
  users: HostAccount[]
  total: number
  page: number
  hostGuestId?: number
}

export interface AccountRequest {
  action: 'create' | 'disable' | 'enable' | 'delete' | 'reset'
  id?: number
  username?: string
  password?: string
}

export interface HostSession {
  name: string
  method: string
  lastSeenAt: string
  expiresAt: string
}

export interface HostEvent {
  action: string
  actionLabel?: string
  ip: string
  createdAt: string
  detail: string
}

export interface HostActivity {
  sessions: HostSession[]
  events: HostEvent[]
}

export interface HostMessage {
  id: number
  author: string
  body: string
  createdAt: string
  mine: boolean
}

export interface HostLink {
  id: number
  type: string
  dirId: string
  path: string
  expiresAt: string | null
  maxUses: number
  uses: number
  valid: boolean
  revoked: boolean
  reason: string
}

export interface LinkOptions {
  ttlMinutes?: number
  maxUses?: number
}

export interface SystemInfo {
  autostartSupported: boolean
  autostart: boolean
  contextMenuSupported: boolean
  contextMenu: boolean
  pendingFile?: string
  version: string
  platform: string
}

export interface HostTransfer {
  id: string
  fileName: string
  direction: 'upload' | 'download'
  bytes: number
  total: number
  bestEffort?: boolean
  averageBps?: number
  cancellable: boolean
}

export interface Release {
  version: string
  url: string
  current: boolean
}

export class ControlError extends Error {
  readonly status?: number
  constructor(message: string, status?: number) {
    super(message)
    this.status = status
  }
}
export class SessionError extends ControlError {
  constructor() {
    super('请从本机的文件传输台重新打开控制中心。')
  }
}

export function messageFor(error: unknown) {
  return error instanceof ControlError ? error.message : '无法连接本机程序，请确认程序仍在运行。'
}

// Remove the launch key before the first request, including Vue Router's history entry.
export function takeLaunchKey() {
  const params = new URLSearchParams(location.hash.slice(1))
  if (!params.has('key')) return null
  const url = location.pathname + location.search
  history.replaceState({ ...history.state, current: url }, '', url)
  return params.get('key')
}

const storageKey = 'ftd-control-session'

export function clearSession() {
  sessionStorage.removeItem(storageKey)
}

async function request<T>(endpoint: string, payload?: object, signal?: AbortSignal): Promise<T> {
  const exchange = endpoint === 'exchange'
  const session = exchange ? null : sessionStorage.getItem(storageKey)
  if (!exchange && !session) throw new SessionError()
  const headers = new Headers({ Accept: 'application/json' })
  if (session) headers.set('Authorization', `Bearer ${session}`)
  if (payload) headers.set('Content-Type', payload instanceof File ? 'application/octet-stream' : 'application/json')
  const response = await fetch(`/control/api/${endpoint}`, {
    method: payload ? 'POST' : 'GET',
    body: payload instanceof File ? payload : JSON.stringify(payload),
    headers,
    signal,
    credentials: 'omit',
    cache: 'no-store',
    // Keep the same-origin POST Origin intact even when the document uses no-referrer.
    referrerPolicy: 'strict-origin',
    redirect: 'error',
  })
  if (response.status === 401 || response.status === 403 || (exchange && !response.ok)) {
    if (!session || session === sessionStorage.getItem(storageKey)) clearSession()
    throw new SessionError()
  }
  const data = await response.json()
  if (!response.ok) {
    const message = typeof data?.error === 'string' ? data.error : ''
    const { password, guestPassword, accessPassword, totpSecret, totpCode } = (payload ?? {}) as Partial<SaveRequest>
    const sensitive = [session, password, guestPassword, accessPassword, totpSecret, totpCode].some(value => value && message.includes(value))
    throw new ControlError(!sensitive && message || '操作未完成，请重试。', response.status)
  }
  return data as T
}

function managed<T>(endpoint: string, managementId: string, payload?: object, signal?: AbortSignal, page?: number) {
  if (!managementId) return Promise.reject(new ControlError('服务已更改，请重新打开。'))
  const params = new URLSearchParams({ managementId })
  if (page !== undefined) params.set('page', String(page))
  return request<T>(`${endpoint}?${params}`, payload, signal)
}

export const control = {
  async exchange(key: string, signal: AbortSignal) {
    clearSession()
    if (!key) throw new SessionError()
    const result = await request<{ session: string }>('exchange', { key }, signal)
    if (signal.aborted || !result.session) throw new SessionError()
    sessionStorage.setItem(storageKey, result.session)
  },
  state: (signal: AbortSignal) => request<HostState>('state', undefined, signal),
  system: (signal: AbortSignal) => request<SystemInfo>('system', undefined, signal),
  storage: (signal?: AbortSignal) => request<StorageInfo>('storage', undefined, signal),
  setStorage: (path: string, migrate = false) => request<{ ok: boolean }>('storage', { path, migrate }),
  profile: (mode: Mode, signal?: AbortSignal) => request<Settings>(`profile?mode=${mode}`, undefined, signal),
  totpSetup: (signal: AbortSignal) => request<TotpSetup>('totp-setup', {}, signal),
  save: (settings: SaveRequest, signal?: AbortSignal) => request<SaveResult>('save', settings, signal),
  command: (name: 'start' | 'stop' | 'stop-now' | 'quit', signal?: AbortSignal) => request(name, {}, signal),
  integration: (name: 'autostart' | 'contextMenu', enabled: boolean) => request(name === 'autostart' ? name : 'context-menu', { enabled }),
  transfers: (signal: AbortSignal) => request<{ items: HostTransfer[] }>('transfers', undefined, signal),
  cancel: (id: string) => request('cancel', { id }),
  update: (signal: AbortSignal) => request<Release>('update', undefined, signal),
  importFile: (file: File, signal?: AbortSignal) => request<{ path: string }>(`import?name=${encodeURIComponent(file.name)}`, file, signal),
  pick: (type: Resource['type'], signal?: AbortSignal) => request<{ path: string }>('pick', { type }, signal),
  droppedFolder: (dropId: string, signal: AbortSignal) => request<{ path: string }>('pick', { type: 'directory', dropId }, signal),
  async link(expected: Resource, kind: 'upload' | 'download', managementId: string, options?: LinkOptions, signal?: AbortSignal) {
    if (expected.disabled) throw new ControlError('已暂停共享，请先恢复共享。')
    if (expected.accountAccess?.mode === 'selected') throw new ControlError('访问范围限于指定账号和管理员，不能创建公开链接。')
    return request<{ path: string }>('link', { id: expected.id, kind, expected, managementId, ttlMinutes: options?.ttlMinutes, maxUses: options?.maxUses }, signal)
  },
  inbox: (signal?: AbortSignal) => request<{ items: InboxItem[]; path: string; truncated: boolean }>('inbox', undefined, signal),
  reveal: (id?: string) => request('reveal', { id }),
  accounts: (managementId: string, page = 1, signal?: AbortSignal) => managed<AccountList>('accounts', managementId, undefined, signal, page),
  account: (managementId: string, input: AccountRequest) => managed('account', managementId, input),
  activity: (managementId: string, signal?: AbortSignal) => managed<HostActivity>('activity', managementId, undefined, signal),
  messages: (managementId: string, signal?: AbortSignal) => managed<{ items: HostMessage[] }>('messages', managementId, undefined, signal),
  message: (managementId: string, body: string) => managed('message', managementId, { body }),
  links: (managementId: string, signal?: AbortSignal) => managed<{ items: HostLink[] }>('links', managementId, undefined, signal),
  revoke: (managementId: string, id: number) => managed('revoke', managementId, { id }),
}
