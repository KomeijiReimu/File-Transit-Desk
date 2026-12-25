export type Mode = 'quick' | 'server'

export interface Resource {
  id: string
  name: string
  type: 'directory' | 'file'
  path: string
  allowDownload: boolean
  allowUpload: boolean
}

export interface Settings {
  mode: Mode
  host: string
  port: number
  username: string
  resources: Resource[]
}

export interface SaveRequest extends Settings {
  password?: string
  guestPassword?: string
  disableGuest?: boolean
}

export interface HostState {
  settings: Settings
  running: boolean
  stopping: boolean
  addresses: string[]
  interfaces: string[]
  inbox: string
  error?: string
  active: number
  adminConfigured: boolean
  guestEnabled: boolean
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
  cancellable: boolean
}

export interface Release {
  version: string
  url: string
  current: boolean
}

export class ControlError extends Error {}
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
    const { password, guestPassword } = (payload ?? {}) as Partial<SaveRequest>
    const sensitive = [session, password, guestPassword].some(value => value && message.includes(value))
    throw new ControlError(!sensitive && message || '操作未完成，请重试。')
  }
  return data as T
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
  profile: (mode: Mode) => request<Settings>(`profile?mode=${mode}`),
  save: (settings: SaveRequest) => request('save', settings),
  command: (name: 'start' | 'stop' | 'quit') => request(name, {}),
  integration: (name: 'autostart' | 'contextMenu', enabled: boolean) => request(name === 'autostart' ? name : 'context-menu', { enabled }),
  transfers: (signal: AbortSignal) => request<{ items: HostTransfer[] }>('transfers', undefined, signal),
  cancel: (id: string) => request('cancel', { id }),
  update: (signal: AbortSignal) => request<Release>('update', undefined, signal),
  importFile: (file: File) => request<{ path: string }>(`import?name=${encodeURIComponent(file.name)}`, file),
  pick: (type: Resource['type']) => request<{ path: string }>('pick', { type }),
  link: (expected: Resource, kind: 'upload' | 'download') => request<{ path: string }>('link', { id: expected.id, kind, expected }),
}
