import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const routerMocks = vi.hoisted(() => ({
  replace: vi.fn(),
  route: { meta: {} as Record<string, unknown>, name: 'files', fullPath: '/files' },
}))

vi.mock('@/router', () => ({
  default: {
    currentRoute: { value: routerMocks.route },
    replace: routerMocks.replace,
  },
}))

import { ApiError, api, parseErrorPayload } from '@/api'
import { createUploadItem, useUploadQueue } from '@/composables/useUploadQueue'
import { requestTransferLease } from '@/services/transferTransport'
import { adminLogin, authState, logout, restoreSession } from '@/auth'
import { advanceAuthenticationEpoch, authenticationEpoch } from '@/authEpoch'
import { acceptExternalAuthSyncEvent } from '@/authSync'
import {
  recordInitialNavigationActivity,
  recordSessionActivity,
  resetSessionActivity,
} from '@/sessionActivity'

type XHREventHandler = ((event?: Event) => void) | null

class MockXMLHttpRequest {
  static instances: MockXMLHttpRequest[] = []
  static throwOnSend: unknown

  method = ''
  url = ''
  requestHeaders: Record<string, string> = {}
  responseHeaders: Record<string, string> = {}
  responseText = ''
  status = 0
  timeout = -1
  withCredentials = false
  body?: Document | XMLHttpRequestBodyInit | null
  upload = { onprogress: null as ((event: ProgressEvent) => void) | null }
  onerror: XHREventHandler = null
  onabort: XHREventHandler = null
  onload: XHREventHandler = null

  constructor() {
    MockXMLHttpRequest.instances.push(this)
  }

  open(method: string, url: string) {
    this.method = method
    this.url = url
  }

  setRequestHeader(name: string, value: string) {
    this.requestHeaders[name] = value
  }

  getResponseHeader(name: string) {
    return this.responseHeaders[name.toLowerCase()] ?? null
  }

  send(body?: Document | XMLHttpRequestBodyInit | null) {
    this.body = body
    if (MockXMLHttpRequest.throwOnSend) throw MockXMLHttpRequest.throwOnSend
  }

  abort() {
    this.onabort?.(new Event('abort'))
  }

  respond(status: number, body: unknown, headers: Record<string, string> = { 'content-type': 'application/json' }) {
    this.status = status
    this.responseText = typeof body === 'string' ? body : JSON.stringify(body)
    this.responseHeaders = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]))
    this.onload?.(new Event('load'))
  }

  failNetwork() {
    this.onerror?.(new Event('error'))
  }
}

function controlledSignal() {
  const listeners = new Set<EventListenerOrEventListenerObject>()
  const signal = {
    aborted: false,
    addEventListener: vi.fn((_type: string, listener: EventListenerOrEventListenerObject) => listeners.add(listener)),
    removeEventListener: vi.fn((_type: string, listener: EventListenerOrEventListenerObject) => listeners.delete(listener)),
  } as unknown as AbortSignal
  return {
    signal,
    abort() {
      ;(signal as unknown as { aborted: boolean }).aborted = true
      listeners.forEach((listener) => {
        if (typeof listener === 'function') listener(new Event('abort'))
        else listener.handleEvent(new Event('abort'))
      })
    },
  }
}

const DEFAULT_SESSION_BINDING = '99999999999999999999999999999999'

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  let responseBody = body
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const record = body as Record<string, unknown>
    if (record.sessionBinding === undefined && (record.code === 'session_idle_recoverable' || record.ok === true)) {
      responseBody = { ...record, sessionBinding: DEFAULT_SESSION_BINDING }
    }
  }
  return new Response(JSON.stringify(responseBody), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks() {
  for (let index = 0; index < 8; index += 1) await Promise.resolve()
}

function authExpiryCalls(spy: ReturnType<typeof vi.spyOn>) {
  return spy.mock.calls.filter(([event]: [Event]) => event.type === 'ft:auth-expired')
}

const multipartLease = { lease: 'lease-secret', uploadUrl: '/api/files/upload-by-lease', expiresAt: 'later' }
const rawLease = { ...multipartLease, rawUploadUrl: '/api/files/upload-raw-by-lease' }
const publicLease = { ...multipartLease, uploadUrl: '/t/share/upload', rawUploadUrl: '/t/upload-raw-by-lease' }

describe('parseErrorPayload', () => {
  afterEach(() => vi.useRealTimers())

  it('extracts JSON message, error and code without echoing HTML', () => {
    expect(parseErrorPayload(400, new Headers(), { message: '参数错误', code: 'bad_input' })).toMatchObject({
      message: '参数错误',
      code: 'bad_input',
    })
    expect(parseErrorPayload(403, new Headers(), { error: '拒绝访问' }).message).toBe('拒绝访问')
    expect(parseErrorPayload(502, new Headers(), '<html><body>proxy secret</body></html>').message).toBe('请求失败（502）')
    expect(parseErrorPayload(500, new Headers(), { message: '<b>unsafe</b>' }).message).toBe('请求失败（500）')
  })

  it('parses Retry-After seconds and HTTP dates', () => {
    expect(parseErrorPayload(429, new Headers({ 'Retry-After': '12' }), { error: '稍后重试' }).retryAfter).toBe(12)
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    expect(parseErrorPayload(429, new Headers({ 'Retry-After': 'Thu, 01 Jan 2026 00:00:05 GMT' }), {}).retryAfter).toBe(5)
  })
})

describe('request credentials and authentication handling', () => {
  beforeEach(() => {
    advanceAuthenticationEpoch()
    resetSessionActivity()
    recordSessionActivity()
    authState.ready = true
    authState.status = 'authenticated'
    authState.authenticated = true
    authState.role = 'user'
    authState.name = 'user'
    authState.user = {
      authenticated: true,
      role: 'user',
      name: 'user',
      sessionBinding: DEFAULT_SESSION_BINDING,
    }
    routerMocks.replace.mockReset()
    routerMocks.route.meta = {}
    routerMocks.route.name = 'files'
    routerMocks.route.fullPath = '/files'
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('omits credentials and suppresses global auth expiry for all public lease requests', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ error: '公开令牌无效', code: 'session_idle_recoverable' }, 401))
      .mockResolvedValueOnce(jsonResponse({ lease: 'u', uploadUrl: '/t/secret/upload', expiresAt: 'later' }))
      .mockResolvedValueOnce(jsonResponse({ url: '/d', expiresAt: 'later' }))
    vi.stubGlobal('fetch', fetchMock)
    const dispatch = vi.spyOn(window, 'dispatchEvent')

    await expect(api.publicTokenInfo('secret')).rejects.toMatchObject({ status: 401, code: 'session_idle_recoverable' })
    await api.createPublicUploadLease('secret', { fileName: 'a.txt', fileSize: 1 })
    await api.createPublicDownloadLease('secret')

    for (const [, options] of fetchMock.mock.calls) {
      expect(options).toMatchObject({ credentials: 'omit' })
    }
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'ft:auth-expired' }))
    expect(routerMocks.replace).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/auth/heartbeat')).toBe(false)
  })

  it('fails closed before fetch for every cookie-protected request when binding is missing', async () => {
    authState.status = 'authenticated'
    authState.authenticated = true
    authState.role = 'admin'
    authState.user = null
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const dispatch = vi.spyOn(window, 'dispatchEvent')

    const requests = [
      api.dirs(),
      api.createUploadLease({ dirId: 'default', path: '', fileName: 'a.txt', fileSize: 1 }),
      api.activeTransfers(),
      api.tokens(),
      api.heartbeat(),
      api.logout(),
      api.changePassword({ currentPassword: 'old', newPassword: 'new' }),
      api.users(),
      api.createUser({ username: 'alice', password: 'secret' }),
      api.updateUser(1, { status: 'disabled' }),
      api.resetUserPassword(1, 'replacement'),
      api.deleteUser(1),
      api.updateAccountPolicy({ registrationEnabled: true, registrationApprovalRequired: true, totpEnabled: true }),
      api.resolveFilePickerAddress('C:\\Archive'),
    ]
    const results = await Promise.allSettled(requests)

    expect(results).toHaveLength(requests.length)
    results.forEach((result) => {
      expect(result.status).toBe('rejected')
      if (result.status === 'rejected') {
        expect(result.reason).toMatchObject({
          status: 409,
          code: 'session_binding_required',
          details: { bindingRequired: true },
        })
        expect(result.reason).not.toMatchObject({ code: 'session_subject_changed' })
      }
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(authExpiryCalls(dispatch)).toHaveLength(0)
    expect(routerMocks.replace).not.toHaveBeenCalled()
  })

  it('keeps identity bootstrap and public requests available without a binding', async () => {
    authState.user = null
    authState.status = 'unknown'
    authState.authenticated = false
    const fetchMock = vi.fn((url: string, _options?: RequestInit) => {
      if (url === '/api/auth/login') return Promise.resolve(jsonResponse({ authenticated: true, role: 'user', sessionBinding: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }))
      if (url === '/api/auth/admin-login') return Promise.resolve(jsonResponse({ authenticated: true, role: 'admin', sessionBinding: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }))
      if (url === '/api/auth/me') return Promise.resolve(jsonResponse({ authenticated: false }))
      if (url === '/api/auth/options') return Promise.resolve(jsonResponse({ accountLoginEnabled: true, registrationEnabled: true, registrationApprovalRequired: true, totpEnabled: true }))
      if (url === '/api/auth/register') return Promise.resolve(jsonResponse({ status: 'pending' }))
      if (url === '/api/auth/account-login') return Promise.resolve(jsonResponse({ authenticated: true, role: 'user', userId: 7, username: 'alice', authMethod: 'account', sessionBinding: 'cccccccccccccccccccccccccccccccc' }))
      if (url === '/t/public/info') return Promise.resolve(jsonResponse({ valid: true }))
      throw new Error(`unexpected URL: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    await expect(api.login('000000')).resolves.toMatchObject({ role: 'user' })
    await expect(api.adminLogin({ username: 'admin', password: 'secret' })).resolves.toMatchObject({ role: 'admin' })
    await expect(api.me()).resolves.toMatchObject({ authenticated: false })
    await expect(api.authOptions()).resolves.toMatchObject({ accountLoginEnabled: true })
    const epoch = authenticationEpoch()
    await expect(api.register({ username: 'alice', password: 'secret', displayName: 'Alice' })).resolves.toEqual({ status: 'pending' })
    expect(authenticationEpoch()).toBe(epoch)
    expect(authState.authenticated).toBe(false)
    await expect(api.accountLogin({ username: 'alice', password: 'secret' })).resolves.toMatchObject({ userId: 7, authMethod: 'account' })
    await expect(api.publicTokenInfo('public')).resolves.toMatchObject({ valid: true })
    expect(fetchMock).toHaveBeenCalledTimes(7)
    for (const [url, options] of fetchMock.mock.calls) {
      expect(new Headers(options?.headers).has('X-Session-Binding')).toBe(false)
      if (url.startsWith('/api/auth/')) expect(options?.credentials).toBe('include')
    }
    expect(fetchMock.mock.calls.find(([url]) => url === '/api/auth/register')?.[1]?.body).toBe(JSON.stringify({ username: 'alice', password: 'secret', displayName: 'Alice' }))
  })

  it('posts only the optional password to the same-origin visit bootstrap without an old binding', async () => {
    const fetchMock = vi.fn(async (_url: string, _options: RequestInit) => jsonResponse({ authenticated: true, authMethod: 'visitor' }))
    vi.stubGlobal('fetch', fetchMock)
    await api.visit()
    await api.visit('1234')
    expect(fetchMock.mock.calls.map(([, init]) => init.body)).toEqual(['{}', '{"password":"1234"}'])
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url).toBe('/api/auth/visit')
      expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', mode: 'same-origin' })
      expect(new Headers(init.headers).has('X-Session-Binding')).toBe(false)
    }
  })

  it('never recovers or expires the existing session for public account authentication failures', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => jsonResponse({ code: 'session_idle_recoverable' }, 401))
    vi.stubGlobal('fetch', fetchMock)
    const epoch = authenticationEpoch()
    for (const operation of [api.authOptions(), api.visit('bad'), api.register({ username: 'alice', password: 'bad' }), api.accountLogin({ username: 'alice', password: 'bad' })]) {
      await expect(operation).rejects.toMatchObject({ status: 401 })
    }
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(authenticationEpoch()).toBe(epoch)
    expect(authState.authenticated).toBe(true)
    expect(routerMocks.replace).not.toHaveBeenCalled()
  })

  it('wires account administration and picker resolution with the current protected binding', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => jsonResponse({ ok: true }))
    vi.stubGlobal('fetch', fetchMock)
    const policy = { registrationEnabled: false, registrationApprovalRequired: true, totpEnabled: false }
    const requests: Array<[() => Promise<unknown>, string, string, unknown?]> = [
      [() => api.users({ query: 'a b', status: 'pending', page: 2, pageSize: 25 }), '/api/admin/users?query=a+b&status=pending&page=2&pageSize=25', 'GET'],
      [() => api.createUser({ username: 'alice', password: 'secret', status: 'active' }), '/api/admin/users', 'POST', { username: 'alice', password: 'secret', status: 'active' }],
      [() => api.updateUser(7, { displayName: 'Alice', status: 'disabled' }), '/api/admin/users/7', 'PUT', { displayName: 'Alice', status: 'disabled' }],
      [() => api.resetUserPassword(7, 'replacement'), '/api/admin/users/7/reset-password', 'POST', { password: 'replacement' }],
      [() => api.deleteUser(7), '/api/admin/users/7', 'DELETE'],
      [() => api.changePassword({ currentPassword: 'old', newPassword: 'new' }), '/api/auth/change-password', 'POST', { currentPassword: 'old', newPassword: 'new' }],
      [() => api.updateAccountPolicy(policy), '/api/config/accounts', 'PUT', policy],
      [() => api.resolveFilePickerAddress('\\\\Server\\Share\\MiXeD'), '/api/config/file-picker/resolve', 'POST', { path: '\\\\Server\\Share\\MiXeD' }],
    ]
    for (const [operation, url, method, body] of requests) {
      await operation()
      const [actualURL, options] = fetchMock.mock.lastCall!
      expect(actualURL).toBe(url)
      expect(options.method || 'GET').toBe(method)
      expect(options.body).toBe(body === undefined ? undefined : JSON.stringify(body))
      expect(new Headers(options.headers).get('X-Session-Binding')).toBe(DEFAULT_SESSION_BINDING)
    }
  })

  it('allows a later operation after binding restoration without resuming the rejected old promise', async () => {
    authState.user = null
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse([]))
    vi.stubGlobal('fetch', fetchMock)

    const oldRequest = api.dirs()
    await expect(oldRequest).rejects.toMatchObject({ status: 409, code: 'session_binding_required' })
    expect(fetchMock).not.toHaveBeenCalled()

    authState.user = {
      authenticated: true,
      role: 'user',
      name: 'restored',
      sessionBinding: 'cccccccccccccccccccccccccccccccc',
    }
    await expect(api.dirs()).resolves.toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await expect(oldRequest).rejects.toMatchObject({ code: 'session_binding_required' })
  })

  it('binds protected cookie requests while excluding public and identity-bootstrap endpoints', async () => {
    const binding = '11111111111111111111111111111111'
    authState.user = { authenticated: true, role: 'user', name: 'user', sessionBinding: binding }
    const fetchMock = vi.fn((url: string, _options?: RequestInit) => {
      if (url === '/api/dirs') return Promise.resolve(jsonResponse([]))
      if (url === '/t/public/info') return Promise.resolve(jsonResponse({ valid: true }))
      if (url === '/api/auth/login') return Promise.resolve(jsonResponse({ authenticated: true, role: 'user', sessionBinding: binding }))
      if (url === '/api/auth/admin-login') return Promise.resolve(jsonResponse({ authenticated: true, role: 'admin', sessionBinding: '22222222222222222222222222222222' }))
      if (url === '/api/auth/me') return Promise.resolve(jsonResponse({ authenticated: true, role: 'user', sessionBinding: binding }))
      if (url === '/api/auth/heartbeat') return Promise.resolve(jsonResponse({ ok: true, sessionBinding: binding }))
      throw new Error(`unexpected URL: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    await api.dirs()
    await api.publicTokenInfo('public')
    await api.login('000000')
    await api.adminLogin({ username: 'admin', password: 'secret' })
    await api.me()
    await api.heartbeat()

    const bindingFor = (url: string) => {
      const call = fetchMock.mock.calls.find(([candidate]) => candidate === url)
      return new Headers(call?.[1]?.headers).get('X-Session-Binding')
    }
    expect(bindingFor('/api/dirs')).toBe(binding)
    expect(bindingFor('/api/auth/heartbeat')).toBe(binding)
    expect(bindingFor('/t/public/info')).toBeNull()
    expect(bindingFor('/api/auth/login')).toBeNull()
    expect(bindingFor('/api/auth/admin-login')).toBeNull()
    expect(bindingFor('/api/auth/me')).toBeNull()
  })

  it.each(['409', 'heartbeat binding mismatch'])('never replays an old request when recovery observes a new cookie subject via %s', async (mode) => {
    const oldBinding = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const newBinding = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    authState.user = { authenticated: true, role: 'user', name: 'old-user', sessionBinding: oldBinding }
    let dirsCalls = 0
    let heartbeatCalls = 0
    let meCalls = 0
    const fetchMock = vi.fn((url: string, _options?: RequestInit) => {
      if (url === '/api/dirs') {
        dirsCalls += 1
        return Promise.resolve(jsonResponse({ error: '空闲超时', code: 'session_idle_recoverable', sessionBinding: oldBinding }, 401))
      }
      if (url === '/api/auth/heartbeat') {
        heartbeatCalls += 1
        return Promise.resolve(mode === '409'
          ? jsonResponse({ error: '主体变化', code: 'session_subject_changed' }, 409)
          : jsonResponse({ ok: true, sessionBinding: newBinding }))
      }
      if (url === '/api/auth/me') {
        meCalls += 1
        return Promise.resolve(jsonResponse({ authenticated: true, role: 'admin', name: 'new-admin', sessionBinding: newBinding }))
      }
      throw new Error(`unexpected URL: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    await expect(api.dirs()).rejects.toMatchObject({ status: 409, code: 'session_subject_changed' })
    expect(dirsCalls).toBe(1)
    expect(heartbeatCalls).toBe(1)
    await vi.waitFor(() => {
      expect(meCalls).toBe(1)
      expect(authState.status).toBe('authenticated')
      expect(authState.role).toBe('admin')
      expect(authState.user?.sessionBinding).toBe(newBinding)
    })

    const dirsCall = fetchMock.mock.calls.find(([url]) => url === '/api/dirs')
    const heartbeatCall = fetchMock.mock.calls.find(([url]) => url === '/api/auth/heartbeat')
    const meCall = fetchMock.mock.calls.find(([url]) => url === '/api/auth/me')
    expect(new Headers(dirsCall?.[1]?.headers).get('X-Session-Binding')).toBe(oldBinding)
    expect(new Headers(heartbeatCall?.[1]?.headers).get('X-Session-Binding')).toBe(oldBinding)
    expect(new Headers(meCall?.[1]?.headers).get('X-Session-Binding')).toBeNull()
    expect(routerMocks.replace).not.toHaveBeenCalled()
  })

  it('rejects a recoverable response for another binding without heartbeat or replay', async () => {
    const oldBinding = 'cccccccccccccccccccccccccccccccc'
    const newBinding = 'dddddddddddddddddddddddddddddddd'
    authState.user = { authenticated: true, role: 'user', name: 'old-user', sessionBinding: oldBinding }
    let dirsCalls = 0
    let heartbeatCalls = 0
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/dirs') {
        dirsCalls += 1
        return Promise.resolve(jsonResponse({ error: '空闲超时', code: 'session_idle_recoverable', sessionBinding: newBinding }, 401))
      }
      if (url === '/api/auth/heartbeat') {
        heartbeatCalls += 1
        return Promise.resolve(jsonResponse({ ok: true, sessionBinding: newBinding }))
      }
      if (url === '/api/auth/me') {
        return Promise.resolve(jsonResponse({ authenticated: true, role: 'admin', name: 'new-admin', sessionBinding: newBinding }))
      }
      throw new Error(`unexpected URL: ${url}`)
    }))

    await expect(api.dirs()).rejects.toMatchObject({ status: 409, code: 'session_subject_changed' })
    expect(dirsCalls).toBe(1)
    expect(heartbeatCalls).toBe(0)
    await vi.waitFor(() => expect(authState.user?.sessionBinding).toBe(newBinding))
  })

  it('treats proactive heartbeat subject changes as revalidation, not logout', async () => {
    const oldBinding = 'abababababababababababababababab'
    const newBinding = 'cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd'
    authState.user = { authenticated: true, role: 'admin', name: 'old-admin', sessionBinding: oldBinding }
    let heartbeatCalls = 0
    let meCalls = 0
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/auth/heartbeat') {
        heartbeatCalls += 1
        return Promise.resolve(jsonResponse({ error: '主体变化', code: 'session_subject_changed' }, 409))
      }
      if (url === '/api/auth/me') {
        meCalls += 1
        return Promise.resolve(jsonResponse({ authenticated: true, role: 'user', name: 'new-user', sessionBinding: newBinding }))
      }
      throw new Error(`unexpected URL: ${url}`)
    }))

    await expect(api.heartbeat()).rejects.toMatchObject({ status: 409, code: 'session_subject_changed' })
    expect(heartbeatCalls).toBe(1)
    await vi.waitFor(() => {
      expect(meCalls).toBe(1)
      expect(authState.status).toBe('authenticated')
      expect(authState.role).toBe('user')
      expect(authState.user?.sessionBinding).toBe(newBinding)
    })
    expect(routerMocks.replace).not.toHaveBeenCalled()
  })

  it('invalidates a pending recovery immediately when another tab reports an auth change', async () => {
    const oldBinding = '12121212121212121212121212121212'
    const newBinding = '34343434343434343434343434343434'
    authState.user = { authenticated: true, role: 'admin', name: 'old-admin', sessionBinding: oldBinding }
    const heartbeat = deferred<Response>()
    let dirsCalls = 0
    let meCalls = 0
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/dirs') {
        dirsCalls += 1
        return Promise.resolve(jsonResponse({ error: '空闲超时', code: 'session_idle_recoverable', sessionBinding: oldBinding }, 401))
      }
      if (url === '/api/auth/heartbeat') return heartbeat.promise
      if (url === '/api/auth/me') {
        meCalls += 1
        return Promise.resolve(jsonResponse({ authenticated: true, role: 'user', name: 'new-user', sessionBinding: newBinding }))
      }
      throw new Error(`unexpected URL: ${url}`)
    }))

    const oldRequest = api.dirs()
    await flushMicrotasks()
    expect(acceptExternalAuthSyncEvent({ id: 'cross-tab-pending-recovery', reason: 'login' })).toBe(true)
    expect(authState.status).toBe('unknown')
    expect(authState.role).toBeUndefined()
    expect(authState.user).toBeNull()

    heartbeat.resolve(jsonResponse({ ok: true, sessionBinding: oldBinding }))
    await expect(oldRequest).rejects.toMatchObject({ status: 409, code: 'session_subject_changed' })
    expect(dirsCalls).toBe(1)
    await vi.waitFor(() => {
      expect(meCalls).toBe(1)
      expect(authState.status).toBe('authenticated')
      expect(authState.role).toBe('user')
      expect(authState.user?.sessionBinding).toBe(newBinding)
    })
  })

  it('shares one heartbeat across concurrent recoverable 401s and retries every request once', async () => {
    const heartbeat = deferred<Response>()
    let dirsCalls = 0
    let policyCalls = 0
    let heartbeatCalls = 0
    const fetchMock = vi.fn((url: string, _options?: RequestInit) => {
      if (url === '/api/auth/heartbeat') {
        heartbeatCalls += 1
        return heartbeat.promise
      }
      if (url === '/api/dirs') {
        dirsCalls += 1
        return Promise.resolve(dirsCalls === 1
          ? jsonResponse({ error: '空闲超时', code: 'session_idle_recoverable' }, 401)
          : jsonResponse([{ id: 'one', name: '目录' }]))
      }
      if (url === '/api/upload-policy') {
        policyCalls += 1
        return Promise.resolve(policyCalls === 1
          ? jsonResponse({ error: '空闲超时', code: 'session_idle_recoverable' }, 401)
          : jsonResponse({ maxFileSize: 10 }))
      }
      throw new Error(`unexpected URL: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    const dispatch = vi.spyOn(window, 'dispatchEvent')

    const dirs = api.dirs()
    const policy = api.uploadLimits()
    await flushMicrotasks()
    expect(heartbeatCalls).toBe(1)
    heartbeat.resolve(jsonResponse({ ok: true }))

    await expect(Promise.all([dirs, policy])).resolves.toHaveLength(2)
    expect(dirsCalls).toBe(2)
    expect(policyCalls).toBe(2)
    expect(heartbeatCalls).toBe(1)
    expect(authExpiryCalls(dispatch)).toHaveLength(0)
    expect(routerMocks.replace).not.toHaveBeenCalled()
  })

  it('shares one heartbeat between proactive activity and a concurrent recoverable 401', async () => {
    const heartbeat = deferred<Response>()
    let heartbeatCalls = 0
    let dirsCalls = 0
    const fetchMock = vi.fn((url: string) => {
      if (url === '/api/auth/heartbeat') {
        heartbeatCalls += 1
        return heartbeat.promise
      }
      dirsCalls += 1
      return Promise.resolve(dirsCalls === 1
        ? jsonResponse({ error: '空闲超时', code: 'session_idle_recoverable' }, 401)
        : jsonResponse([]))
    })
    vi.stubGlobal('fetch', fetchMock)

    const proactive = api.heartbeat()
    const dirs = api.dirs()
    await flushMicrotasks()
    expect(heartbeatCalls).toBe(1)
    heartbeat.resolve(jsonResponse({ ok: true }))

    await expect(Promise.all([proactive, dirs])).resolves.toHaveLength(2)
    expect(heartbeatCalls).toBe(1)
    expect(dirsCalls).toBe(2)
  })

  it('denies public heartbeat at the bottom layer when no activity permit exists', async () => {
    resetSessionActivity()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    await expect(api.heartbeat()).rejects.toMatchObject({
      status: 0,
      code: 'session_activity_required',
      details: { denied: true },
    })

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('lets a late no-permit poll reuse a successful activity-authorized completed heartbeat', async () => {
    resetSessionActivity()
    const firstPollResponse = deferred<Response>()
    let dirsCalls = 0
    let heartbeatCalls = 0
    const fetchMock = vi.fn((url: string) => {
      if (url === '/api/auth/heartbeat') {
        heartbeatCalls += 1
        return Promise.resolve(jsonResponse({ ok: true }))
      }
      dirsCalls += 1
      return dirsCalls === 1 ? firstPollResponse.promise : Promise.resolve(jsonResponse([]))
    })
    vi.stubGlobal('fetch', fetchMock)
    const dispatch = vi.spyOn(window, 'dispatchEvent')

    const poll = api.dirs()
    recordSessionActivity()
    await expect(api.heartbeat()).resolves.toMatchObject({ ok: true })
    firstPollResponse.resolve(jsonResponse({ error: '空闲超时', code: 'session_idle_recoverable' }, 401))

    await expect(poll).resolves.toEqual([])
    expect(heartbeatCalls).toBe(1)
    expect(dirsCalls).toBe(2)
    expect(authState.status).toBe('authenticated')
    expect(authExpiryCalls(dispatch)).toHaveLength(0)
    expect(routerMocks.replace).not.toHaveBeenCalled()
  })

  it.each([
    ['network error', () => Promise.reject(new TypeError('offline')), 0],
    ['503 response', () => Promise.resolve(jsonResponse({ error: '暂时不可用' }, 503)), 503],
  ])('reuses an activity-authorized completed %s for a late no-permit poll', async (_label, heartbeatResponse, expectedStatus) => {
    resetSessionActivity()
    const firstPollResponse = deferred<Response>()
    let dirsCalls = 0
    let heartbeatCalls = 0
    const fetchMock = vi.fn((url: string) => {
      if (url === '/api/auth/heartbeat') {
        heartbeatCalls += 1
        return heartbeatResponse()
      }
      dirsCalls += 1
      return dirsCalls === 1 ? firstPollResponse.promise : Promise.resolve(jsonResponse([]))
    })
    vi.stubGlobal('fetch', fetchMock)
    const dispatch = vi.spyOn(window, 'dispatchEvent')

    const pollFailure = api.dirs().then(() => undefined, (error: unknown) => error)
    recordSessionActivity()
    let heartbeatFailure: unknown
    try {
      await api.heartbeat()
    } catch (error) {
      heartbeatFailure = error
    }
    expect(heartbeatFailure).toMatchObject({ status: expectedStatus })
    firstPollResponse.resolve(jsonResponse({ error: '空闲超时', code: 'session_idle_recoverable' }, 401))

    await expect(pollFailure).resolves.toBe(heartbeatFailure)
    expect(heartbeatCalls).toBe(1)
    expect(dirsCalls).toBe(1)
    expect(authState.status).toBe('authenticated')
    expect(authExpiryCalls(dispatch)).toHaveLength(0)
    expect(routerMocks.replace).not.toHaveBeenCalled()
  })

  it('still expires a late no-permit poll from an activity-authorized completed auth failure', async () => {
    resetSessionActivity()
    const firstPollResponse = deferred<Response>()
    let dirsCalls = 0
    let heartbeatCalls = 0
    const fetchMock = vi.fn((url: string) => {
      if (url === '/api/auth/heartbeat') {
        heartbeatCalls += 1
        return Promise.resolve(jsonResponse({ error: '会话已失效', code: 'session_expired' }, 401))
      }
      dirsCalls += 1
      return dirsCalls === 1 ? firstPollResponse.promise : Promise.resolve(jsonResponse([]))
    })
    vi.stubGlobal('fetch', fetchMock)
    const dispatch = vi.spyOn(window, 'dispatchEvent')

    const pollFailure = api.dirs().then(() => undefined, (error: unknown) => error)
    recordSessionActivity()
    await expect(api.heartbeat()).rejects.toMatchObject({ status: 401 })
    firstPollResponse.resolve(jsonResponse({ error: '空闲超时', code: 'session_idle_recoverable' }, 401))

    await expect(pollFailure).resolves.toMatchObject({ status: 401 })
    expect(heartbeatCalls).toBe(1)
    expect(dirsCalls).toBe(1)
    expect(authState.status).toBe('anonymous')
    expect(authExpiryCalls(dispatch)).toHaveLength(1)
    expect(routerMocks.replace).toHaveBeenCalledTimes(1)
  })

  it('does not let an activity-free heartbeat source authorize recovery', async () => {
    resetSessionActivity()
    let heartbeatCalls = 0
    let dirsCalls = 0
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/auth/heartbeat') {
        heartbeatCalls += 1
        return Promise.resolve(jsonResponse({ ok: true }))
      }
      dirsCalls += 1
      return Promise.resolve(jsonResponse({ error: '空闲超时', code: 'session_idle_recoverable' }, 401))
    }))
    const dispatch = vi.spyOn(window, 'dispatchEvent')

    await expect(api.heartbeat()).rejects.toMatchObject({ code: 'session_activity_required' })
    await expect(api.dirs()).rejects.toMatchObject({ status: 401 })

    expect(heartbeatCalls).toBe(0)
    expect(dirsCalls).toBe(1)
    expect(authExpiryCalls(dispatch)).toHaveLength(1)
  })

  it('can recover the cookie-authenticated session probe without redirecting it', async () => {
    let meCalls = 0
    let heartbeatCalls = 0
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/auth/heartbeat') {
        heartbeatCalls += 1
        return Promise.resolve(jsonResponse({ ok: true }))
      }
      meCalls += 1
      return Promise.resolve(meCalls === 1
        ? jsonResponse({ error: '空闲超时', code: 'session_idle_recoverable' }, 401)
        : jsonResponse({ authenticated: true, role: 'user' }))
    }))
    const dispatch = vi.spyOn(window, 'dispatchEvent')

    await expect(api.me()).resolves.toMatchObject({ authenticated: true })

    expect(meCalls).toBe(2)
    expect(heartbeatCalls).toBe(1)
    expect(authExpiryCalls(dispatch)).toHaveLength(0)
    expect(routerMocks.replace).not.toHaveBeenCalled()
  })

  it('recovers a visible cold-start session in grace from its one initial navigation permit', async () => {
    resetSessionActivity()
    recordInitialNavigationActivity(true)
    authState.ready = false
    authState.status = 'unknown'
    authState.authenticated = false
    authState.user = null
    let meCalls = 0
    let heartbeatCalls = 0
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/auth/heartbeat') {
        heartbeatCalls += 1
        return Promise.resolve(jsonResponse({ ok: true }))
      }
      meCalls += 1
      return Promise.resolve(meCalls === 1
        ? jsonResponse({ error: '空闲超时', code: 'session_idle_recoverable' }, 401)
        : jsonResponse({ authenticated: true, role: 'user', name: 'restored', sessionBinding: DEFAULT_SESSION_BINDING }))
    }))

    await expect(restoreSession()).resolves.toMatchObject({ restored: true, status: 'authenticated' })

    expect(meCalls).toBe(2)
    expect(heartbeatCalls).toBe(1)
    expect(authState.status).toBe('authenticated')
  })

  it('does not grant or recover a hidden cold-start session', async () => {
    resetSessionActivity()
    recordInitialNavigationActivity(false)
    authState.ready = false
    authState.status = 'unknown'
    authState.authenticated = false
    authState.user = null
    let meCalls = 0
    let heartbeatCalls = 0
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/auth/heartbeat') {
        heartbeatCalls += 1
        return Promise.resolve(jsonResponse({ ok: true }))
      }
      meCalls += 1
      return Promise.resolve(jsonResponse({ error: '空闲超时', code: 'session_idle_recoverable' }, 401))
    }))

    await expect(restoreSession()).resolves.toMatchObject({ restored: false, status: 'anonymous' })

    expect(meCalls).toBe(1)
    expect(heartbeatCalls).toBe(0)
    expect(authState.status).toBe('anonymous')
  })

  it('does not let three-second polling refresh an expired activity permit', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    resetSessionActivity()
    recordSessionActivity()
    let heartbeatCalls = 0
    let businessCalls = 0
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/auth/heartbeat') {
        heartbeatCalls += 1
        return Promise.resolve(jsonResponse({ ok: true }))
      }
      businessCalls += 1
      return Promise.resolve(Date.now() < 78_000
        ? jsonResponse([])
        : jsonResponse({ error: '空闲超时', code: 'session_idle_recoverable' }, 401))
    }))
    const dispatch = vi.spyOn(window, 'dispatchEvent')

    for (let now = 3_000; now <= 75_000; now += 3_000) {
      vi.setSystemTime(now)
      await expect(api.dirs()).resolves.toEqual([])
    }
    vi.setSystemTime(78_000)
    await expect(api.dirs()).rejects.toMatchObject({ status: 401, code: 'session_idle_recoverable' })

    expect(businessCalls).toBe(26)
    expect(heartbeatCalls).toBe(0)
    expect(authExpiryCalls(dispatch)).toHaveLength(1)
    expect(routerMocks.replace).toHaveBeenCalledTimes(1)
  })

  it('broadcasts only once when a shared recovery is definitively rejected', async () => {
    let heartbeatCalls = 0
    const fetchMock = vi.fn((url: string) => {
      if (url === '/api/auth/heartbeat') {
        heartbeatCalls += 1
        return Promise.resolve(jsonResponse({ error: '会话已失效', code: 'session_expired' }, 401))
      }
      return Promise.resolve(jsonResponse({ error: '空闲超时', code: 'session_idle_recoverable' }, 401))
    })
    vi.stubGlobal('fetch', fetchMock)
    const dispatch = vi.spyOn(window, 'dispatchEvent')

    const results = await Promise.allSettled([api.dirs(), api.uploadLimits()])

    expect(results.every((result) => result.status === 'rejected')).toBe(true)
    expect(heartbeatCalls).toBe(1)
    expect(authExpiryCalls(dispatch)).toHaveLength(1)
    expect(routerMocks.replace).toHaveBeenCalledTimes(1)
  })

  it('does not recover twice when the retried request is still unauthorized', async () => {
    let businessCalls = 0
    let heartbeatCalls = 0
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/auth/heartbeat') {
        heartbeatCalls += 1
        return Promise.resolve(jsonResponse({ ok: true }))
      }
      businessCalls += 1
      return Promise.resolve(jsonResponse({
        error: businessCalls === 1 ? '空闲超时' : '仍未授权',
        code: 'session_idle_recoverable',
      }, 401))
    }))
    const dispatch = vi.spyOn(window, 'dispatchEvent')

    await expect(api.dirs()).rejects.toMatchObject({ status: 401 })

    expect(businessCalls).toBe(2)
    expect(heartbeatCalls).toBe(1)
    expect(authExpiryCalls(dispatch)).toHaveLength(1)
    expect(routerMocks.replace).toHaveBeenCalledTimes(1)
  })

  it('surfaces recovery network and 5xx errors without expiring auth', async () => {
    let networkHeartbeat = true
    const fetchMock = vi.fn((url: string) => {
      if (url === '/api/auth/heartbeat') {
        if (networkHeartbeat) {
          networkHeartbeat = false
          return Promise.reject(new TypeError('offline'))
        }
        return Promise.resolve(jsonResponse({ error: '暂时不可用' }, 503))
      }
      return Promise.resolve(jsonResponse({ error: '空闲超时', code: 'session_idle_recoverable' }, 401))
    })
    vi.stubGlobal('fetch', fetchMock)
    const dispatch = vi.spyOn(window, 'dispatchEvent')

    await expect(api.dirs()).rejects.toMatchObject({ status: 0 })
    await expect(api.uploadLimits()).rejects.toMatchObject({ status: 503 })

    expect(authExpiryCalls(dispatch)).toHaveLength(0)
    expect(routerMocks.replace).not.toHaveBeenCalled()
  })

  it('releases recovery after a heartbeat timeout so a later request can try again', async () => {
    vi.useFakeTimers()
    let businessCalls = 0
    let heartbeatCalls = 0
    const fetchMock = vi.fn((url: string, options?: RequestInit) => {
      if (url === '/api/auth/heartbeat') {
        heartbeatCalls += 1
        if (heartbeatCalls === 1) {
          return new Promise<Response>((_resolve, reject) => {
            options?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
          })
        }
        return Promise.resolve(jsonResponse({ ok: true }))
      }
      businessCalls += 1
      return Promise.resolve(businessCalls < 3
        ? jsonResponse({ error: '空闲超时', code: 'session_idle_recoverable' }, 401)
        : jsonResponse([]))
    })
    vi.stubGlobal('fetch', fetchMock)
    const dispatch = vi.spyOn(window, 'dispatchEvent')

    const timedOut = api.dirs()
    const timedOutExpectation = expect(timedOut).rejects.toMatchObject({ status: 0, aborted: true })
    await flushMicrotasks()
    expect(heartbeatCalls).toBe(1)
    await vi.advanceTimersByTimeAsync(9_000)
    await timedOutExpectation

    await expect(api.dirs()).resolves.toEqual([])
    expect(heartbeatCalls).toBe(2)
    expect(businessCalls).toBe(3)
    expect(authExpiryCalls(dispatch)).toHaveLength(0)
  })

  it('does not replay an old ordinary-user request after switching to an administrator', async () => {
    const heartbeat = deferred<Response>()
    let dirsCalls = 0
    let heartbeatCalls = 0
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/auth/heartbeat') {
        heartbeatCalls += 1
        return heartbeat.promise
      }
      if (url === '/api/auth/admin-login') {
        return Promise.resolve(jsonResponse({ authenticated: true, role: 'admin', name: 'root', sessionBinding: 'abababababababababababababababab' }))
      }
      dirsCalls += 1
      return Promise.resolve(jsonResponse({ error: '空闲超时', code: 'session_idle_recoverable' }, 401))
    }))
    const dispatch = vi.spyOn(window, 'dispatchEvent')

    const oldRequest = api.dirs()
    const oldResult = expect(oldRequest).rejects.toMatchObject({ status: 409, code: 'session_subject_changed' })
    await flushMicrotasks()
    expect(heartbeatCalls).toBe(1)
    await adminLogin('root', 'secret')
    heartbeat.resolve(jsonResponse({ ok: true }))
    await oldResult

    expect(dirsCalls).toBe(1)
    expect(authState.status).toBe('authenticated')
    expect(authState.role).toBe('admin')
    expect(authExpiryCalls(dispatch)).toHaveLength(0)
    expect(routerMocks.replace).not.toHaveBeenCalled()
  })

  it('does not recover or replay an old request after logout begins', async () => {
    const heartbeat = deferred<Response>()
    let dirsCalls = 0
    let heartbeatCalls = 0
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/auth/heartbeat') {
        heartbeatCalls += 1
        return heartbeat.promise
      }
      if (url === '/api/auth/logout') return Promise.resolve(jsonResponse({ ok: true }))
      dirsCalls += 1
      return Promise.resolve(jsonResponse({ error: '空闲超时', code: 'session_idle_recoverable' }, 401))
    }))

    const oldRequest = api.dirs()
    const oldResult = expect(oldRequest).rejects.toMatchObject({ status: 409, code: 'session_subject_changed' })
    await flushMicrotasks()
    expect(heartbeatCalls).toBe(1)
    await logout()
    heartbeat.resolve(jsonResponse({ ok: true }))
    await oldResult

    expect(dirsCalls).toBe(1)
    expect(authState.status).toBe('anonymous')
    expect(authState.authenticated).toBe(false)
    expect(routerMocks.replace).not.toHaveBeenCalled()
  })

  it('clears and broadcasts only once for concurrent expiry in the same epoch, even on a public route', async () => {
    routerMocks.route.meta = { public: true }
    routerMocks.route.name = 'share'
    routerMocks.route.fullPath = '/share/token'
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ error: '会话已失效' }, 401)))
    const dispatch = vi.spyOn(window, 'dispatchEvent')
    const requestEpoch = authenticationEpoch()

    const results = await Promise.allSettled([api.dirs(), api.uploadLimits()])

    expect(results.every((result) => result.status === 'rejected')).toBe(true)
    expect(authState.status).toBe('anonymous')
    expect(authState.authenticated).toBe(false)
    expect(authenticationEpoch()).toBe(requestEpoch + 1)
    expect(authExpiryCalls(dispatch)).toHaveLength(1)
    expect(routerMocks.replace).not.toHaveBeenCalled()
  })

  it('clears and broadcasts on the login route without starting redundant navigation', async () => {
    routerMocks.route.meta = { public: true }
    routerMocks.route.name = 'login'
    routerMocks.route.fullPath = '/login'
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ error: '会话已失效' }, 401)))
    const dispatch = vi.spyOn(window, 'dispatchEvent')

    await expect(api.dirs()).rejects.toMatchObject({ status: 401 })

    expect(authState.status).toBe('anonymous')
    expect(authExpiryCalls(dispatch)).toHaveLength(1)
    expect(routerMocks.replace).not.toHaveBeenCalled()
  })

  it('discards stale reads without implying the user tried to change data', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse([])))
    const request = api.dirs()
    advanceAuthenticationEpoch()
    await expect(request).rejects.toMatchObject({
      code: 'session_subject_changed', details: { stale: true }, message: '登录状态已变化，请刷新页面。',
    })
  })

  it.each([false, true])('does not report a completed write as unexecuted after a session change (recovery: %s)', async recover => {
    const response = deferred<Response>()
    const dispatched = deferred<void>()
    let writes = 0
    const fetchMock = vi.fn((url: string) => {
      if (url === '/api/auth/heartbeat') return Promise.resolve(jsonResponse({ ok: true }))
      writes++
      if (recover && writes === 1) return Promise.resolve(jsonResponse({ code: 'session_idle_recoverable' }, 401))
      dispatched.resolve()
      return response.promise
    })
    vi.stubGlobal('fetch', fetchMock)
    const request = api.updateUser(7, { status: 'disabled' })
    await dispatched.promise
    advanceAuthenticationEpoch()
    response.resolve(jsonResponse({ ok: true }))
    await expect(request).rejects.toMatchObject({
      status: 409, code: 'session_subject_changed', details: { stale: true },
      message: '登录状态已变化，请先核对操作结果。',
    })
    expect(writes).toBe(recover ? 2 : 1)
    expect(authState.status).toBe('authenticated')
  })

  it('replays a modifying JSON request at most once in the same epoch', async () => {
    let updateCalls = 0
    let handlerExecutions = 0
    let heartbeatCalls = 0
    const fetchMock = vi.fn((url: string, _options?: RequestInit) => {
      if (url === '/api/auth/heartbeat') {
        heartbeatCalls += 1
        return Promise.resolve(jsonResponse({ ok: true }))
      }
      updateCalls += 1
      if (updateCalls === 1) {
        return Promise.resolve(jsonResponse({ error: '空闲超时', code: 'session_idle_recoverable' }, 401))
      }
      handlerExecutions += 1
      return Promise.resolve(jsonResponse({ allowedExtensions: ['txt'], blockedExtensions: ['exe'] }))
    })
    vi.stubGlobal('fetch', fetchMock)
    const payload = { allowedExtensions: ['txt'], blockedExtensions: ['exe'] }

    await expect(api.updateUploadPolicy(payload)).resolves.toMatchObject(payload)

    const modifyingCalls = fetchMock.mock.calls.filter(([url]) => url === '/api/config/upload-policy')
    expect(modifyingCalls).toHaveLength(2)
    expect(modifyingCalls.map(([, options]) => options?.body)).toEqual([
      JSON.stringify(payload),
      JSON.stringify(payload),
    ])
    expect(handlerExecutions).toBe(1)
    expect(heartbeatCalls).toBe(1)
  })

  it('broadcasts and redirects for a protected 401', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ error: '会话过期' }, 401)))
    const dispatch = vi.spyOn(window, 'dispatchEvent')
    routerMocks.replace.mockImplementationOnce(() => {
      expect(authState.status).toBe('anonymous')
    })

    await expect(api.dirs()).rejects.toMatchObject({ status: 401, message: '会话过期' })

    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'ft:auth-expired' }))
    expect(routerMocks.replace).toHaveBeenCalledWith({ name: 'login', query: { redirect: '/files' } })
  })
})

describe('XHR upload behavior', () => {
  beforeEach(() => {
    MockXMLHttpRequest.instances = []
    MockXMLHttpRequest.throwOnSend = undefined
    vi.stubGlobal('XMLHttpRequest', MockXMLHttpRequest)
    authState.user = {
      authenticated: true,
      role: 'user',
      name: 'user',
      sessionBinding: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
    }
  })

  afterEach(() => vi.unstubAllGlobals())

  it('keeps Bearer transfer networking available when the Cookie session binding is absent', async () => {
    authState.user = null
    const promise = api.uploadByLease(multipartLease, new File(['ok'], 'ok.txt'))
    const xhr = MockXMLHttpRequest.instances[0]

    expect(xhr.withCredentials).toBe(false)
    expect(xhr.requestHeaders.Authorization).toBe('Bearer lease-secret')
    expect(xhr.requestHeaders['X-Session-Binding']).toBeUndefined()
    expect(xhr.body).toBeInstanceOf(FormData)
    xhr.respond(200, { ok: true })
    await expect(promise).resolves.toMatchObject({ ok: true })
  })

  it.each([404, 405])('only falls back to multipart on an absent lease endpoint (%i)', async status => {
    const request = vi.fn().mockResolvedValueOnce(jsonResponse({}, status)).mockResolvedValueOnce(jsonResponse(publicLease))
    vi.stubGlobal('fetch', request)
    const file = new File(['x'], 'x.txt')
    const legacy = api.publicUpload('share', file)
    await flushMicrotasks()
    const multipart = MockXMLHttpRequest.instances[0]
    expect(multipart.url).toContain('/t/share/upload')
    expect(multipart.body).toBeInstanceOf(FormData)
    multipart.respond(200, { ok: true })
    await legacy
    const raw = api.publicUpload('share', file, { operationId: 'a'.repeat(32) })
    await flushMicrotasks()
    expect(JSON.parse(request.mock.calls[1][1].body).operationId).toBe('a'.repeat(32))
    MockXMLHttpRequest.instances[1].respond(status, { error: '拒绝上传' })
    await expect(raw).rejects.toMatchObject({ status })
    expect(MockXMLHttpRequest.instances).toHaveLength(2)
  })

  it('renews the public lease ID after a network loss but never retries a conflict', async () => {
    const request = vi.fn().mockRejectedValueOnce(new TypeError('network'))
      .mockResolvedValueOnce(jsonResponse({ code: 'upload_operation_conflict' }, 409))
    vi.stubGlobal('fetch', request)
    const state = useUploadQueue({
      acquireHold: () => () => {},
      errorMessage: () => '断网',
      uploadFile: async (item, options) => { await api.publicUpload('share', item.file, options) },
    })
    state.add(createUploadItem('one', new File(['x'], 'x.txt')))
    await state.uploadAll()
    expect(request).toHaveBeenCalledTimes(1)
    const item = state.queue.value[0]
    const original = item.operationId
    expect(item.status).toBe('error')
    await state.retry(item)
    expect(item.status).toBe('unknown')
    expect(item.operationId).not.toBe(original)
    expect(request.mock.calls.map(([, init]) => JSON.parse(init.body).operationId)).toEqual([original, item.operationId])
    expect(await state.retry(item)).toBe(false)
    await state.uploadAll()
    expect(request).toHaveBeenCalledTimes(2)
    expect(MockXMLHttpRequest.instances).toHaveLength(0)
  })

  describe.each(['session', 'public'])('%s lease validation', kind => {
    const valid = kind === 'session' ? rawLease : publicLease
    const wrongKind = kind === 'session' ? publicLease : rawLease
    function createQueue() {
      return useUploadQueue({
        acquireHold: () => () => {},
        errorMessage: error => (error as Error).message,
        checkOperation: api.checkUploadOperation,
        uploadFile: async ({ file }, options) => {
          if (kind === 'public') {
            await api.publicUpload('share', file, options)
          } else {
            const lease = await requestTransferLease(() => api.createUploadLease({
              dirId: 'uploads', path: '', fileName: file.name, fileSize: file.size, operationId: options.operationId,
            }), options, ApiError)
            await api.uploadByLease(lease, file, options)
          }
        },
      })
    }

    it.each(['cancelled', 'unknown', 'completed'])('reconciles a synchronous send failure with a %s result', async outcome => {
      const request = vi.fn()
        .mockResolvedValueOnce(jsonResponse({ ...valid, operationToken: 'receipt' }))
        .mockResolvedValueOnce(jsonResponse({ state: 'ready' }))
        .mockResolvedValueOnce(jsonResponse({ state: outcome }))
      vi.stubGlobal('fetch', request)
      MockXMLHttpRequest.throwOnSend = new DOMException('bad state', 'InvalidStateError')
      const queue = createQueue()
      const item = createUploadItem('one', new File(['x'], 'x.txt'))
      const original = item.operationId
      queue.add(item)
      await queue.uploadAll()
      expect(request).toHaveBeenCalledTimes(3)
      expect(request.mock.calls[1][0]).toMatch(/\/t\/upload-operation$/)
      expect(request.mock.calls[1][1].method).toBe('GET')
      expect(request.mock.calls[2][0]).toMatch(/\/t\/upload-operation\/cancel$/)
      expect(request.mock.calls[2][1].method).toBe('POST')
      expect(request.mock.calls[2][1].headers.get('Authorization')).toBe('Bearer receipt')
      expect(MockXMLHttpRequest.instances).toHaveLength(1)
      expect(item.operationId).toBe(original)
      if (outcome === 'cancelled') {
        expect(item.status).toBe('error')
        MockXMLHttpRequest.throwOnSend = undefined
        request.mockResolvedValueOnce(jsonResponse({ ...valid, operationToken: 'new-receipt' }))
        const retry = queue.retry(item)
        await flushMicrotasks()
        expect(JSON.parse(request.mock.calls[3][1].body).operationId).toBe(original)
        expect(MockXMLHttpRequest.instances).toHaveLength(2)
        MockXMLHttpRequest.instances[1].respond(200, { ok: true })
        await retry
      } else {
        expect(await queue.retry(item)).toBe(false)
        if (outcome === 'unknown') {
          expect(item).toMatchObject({ status: 'unknown', operationToken: 'receipt' })
          request.mockResolvedValueOnce(jsonResponse({ state: 'completed' }))
          await queue.recheck(item)
          expect(request.mock.calls[3][1].headers.get('Authorization')).toBe('Bearer receipt')
        }
        expect(MockXMLHttpRequest.instances).toHaveLength(1)
      }
      expect(item.status).toBe('success')
      expect(item.operationToken).toBeUndefined()
    })

    it.each(['interrupted', 'empty', 'blank credential', 'no path', 'external', 'wrong kind', 'wrong token', '502', '504',
      ...(kind === 'public' ? ['multipart with raw receipt'] : []),
    ])('sends no body on %s and renews only on manual retry', async scenario => {
      const invalid: Record<string, unknown> = {
        empty: {},
        'blank credential': { ...valid, lease: '  ' },
        'no path': { lease: 'orphan' },
        external: { ...valid, rawUploadUrl: 'https://example.org/upload' },
        'wrong kind': wrongKind,
        'wrong token': { ...valid, uploadUrl: '/t/another/upload' },
        'multipart with raw receipt': { lease: 'lease', uploadUrl: '/t/share/upload', operationToken: 'receipt' },
      }
      const response = jsonResponse(invalid[scenario] ?? {}, Number(scenario) || 200)
      if (scenario === 'interrupted') vi.spyOn(response, 'text').mockRejectedValue(new TypeError('response interrupted'))
      const request = vi.fn().mockResolvedValueOnce(response).mockResolvedValueOnce(jsonResponse(valid))
      vi.stubGlobal('fetch', request)
      const queue = createQueue()
      const item = createUploadItem('one', new File(['x'], 'x.txt'))
      const original = item.operationId
      queue.add(item)
      await queue.uploadAll()
      expect(item.status).toBe('error')
      if (scenario === 'interrupted') expect(item.error).toContain('响应中断')
      expect(item.operationId).toBe(original)
      expect(request).toHaveBeenCalledTimes(1)
      expect(MockXMLHttpRequest.instances).toHaveLength(0)
      const retry = queue.retry(item)
      await flushMicrotasks()
      expect(item.operationId).not.toBe(original)
      expect(request.mock.calls.map(([, init]) => JSON.parse(init.body).operationId)).toEqual([original, item.operationId])
      expect(MockXMLHttpRequest.instances).toHaveLength(1)
      MockXMLHttpRequest.instances[0].respond(200, { ok: true })
      await retry
      expect(item.status).toBe('success')
    })
  })

  it('accepts a public multipart-only lease bound to this link', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(jsonResponse({ lease: 'legacy', uploadUrl: '/t/share/upload' })))
    const pending = api.publicUpload('share', new File(['x'], 'x.txt'))
    await flushMicrotasks()
    const xhr = MockXMLHttpRequest.instances[0]
    expect(xhr.body).toBeInstanceOf(FormData)
    expect(xhr.requestHeaders.Authorization).toBe('Bearer legacy')
    xhr.respond(200, { ok: true })
    await pending
  })

  it.each([true, false])('reconciles lost raw responses using only the operation token (cancel=%s)', async cancel => {
    const request = vi.fn().mockResolvedValue(jsonResponse({ state: 'completed', fileName: 'x (1).txt' }))
    vi.stubGlobal('fetch', request)
    const control = controlledSignal()
    const promise = api.uploadByLease({ ...rawLease, operationToken: 'receipt' }, new File(['x'], 'x.txt'), { signal: control.signal })
    if (cancel) control.abort()
    else MockXMLHttpRequest.instances[0].failNetwork()
    await expect(promise).resolves.toMatchObject({ ok: true, fileName: 'x (1).txt' })
    const [url, options] = request.mock.calls[0]
    expect(url).toMatch(cancel ? /\/t\/upload-operation\/cancel$/ : /\/t\/upload-operation$/)
    expect(options).toMatchObject({ credentials: 'omit', method: cancel ? 'POST' : 'GET' })
    expect(options.headers.get('Authorization')).toBe('Bearer receipt')
    expect(options.headers.has('X-Session-Binding')).toBe(false)
    expect(MockXMLHttpRequest.instances).toHaveLength(1)
  })

  it('does not send a file if a public lease arrives after leaving the link', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(publicLease)))
    const pending = api.publicUpload('share', new File(['x'], 'x.txt'), { canStartTransfer: () => false })
    await expect(pending).rejects.toMatchObject({ status: 0 })
    expect(MockXMLHttpRequest.instances).toHaveLength(0)
  })

  it.each(['committing', 'unknown', 'cancelled', 'failed', 'legacy'])('distinguishes %s when an upload is interrupted', async state => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ state })))
    const operationToken = state === 'legacy' ? undefined : 'receipt'
    const onUnconfirmed = vi.fn()
    const pending = api.uploadByLease({ ...multipartLease, operationToken }, new File(['x'], 'x.txt'), { onUnconfirmed })
    MockXMLHttpRequest.instances[0].failNetwork()
    await expect(pending).rejects.toMatchObject({ status: 0 })
    if (state === 'failed' || state === 'cancelled') expect(onUnconfirmed).not.toHaveBeenCalled()
    else expect(onUnconfirmed).toHaveBeenCalledWith(operationToken)
  })

  it('keeps lease multipart timeout unlimited and credential-free, then cleans up on success', async () => {
    const control = controlledSignal()
    const promise = api.uploadByLease(multipartLease, new File(['ok'], 'ok.txt'), { signal: control.signal })
    const xhr = MockXMLHttpRequest.instances[0]
    expect(xhr.timeout).toBe(0)
    expect(xhr.withCredentials).toBe(false)
    expect(xhr.requestHeaders.Authorization).toBe('Bearer lease-secret')
    expect(xhr.requestHeaders['X-Session-Binding']).toBeUndefined()
    xhr.respond(200, { ok: true, uploaded: 1 })

    await expect(promise).resolves.toMatchObject({ ok: true })
    expect(control.signal.removeEventListener).toHaveBeenCalledWith('abort', expect.any(Function))
  })

  it('parses multipart HTTP errors and cleans the abort listener', async () => {
    const control = controlledSignal()
    const promise = api.uploadByLease(multipartLease, new File(['x'], 'x.txt'), { signal: control.signal })
    MockXMLHttpRequest.instances[0].respond(429, { error: '请求过多', code: 'rate_limited' }, {
      'content-type': 'application/json',
      'retry-after': '3',
    })

    await expect(promise).rejects.toMatchObject({ status: 429, code: 'rate_limited', retryAfter: 3 })
    expect(control.signal.removeEventListener).toHaveBeenCalledWith('abort', expect.any(Function))
  })

  it('uses credential-free unlimited raw upload and cleans up on success', async () => {
    const control = controlledSignal()
    const promise = api.uploadByLease({
      lease: 'lease-secret',
      uploadUrl: multipartLease.uploadUrl,
      rawUploadUrl: rawLease.rawUploadUrl,
      expiresAt: 'later',
    }, new File(['raw'], 'raw.txt'), { signal: control.signal })
    const xhr = MockXMLHttpRequest.instances[0]
    expect(xhr.timeout).toBe(0)
    expect(xhr.withCredentials).toBe(false)
    expect(xhr.requestHeaders.Authorization).toBe('Bearer lease-secret')
    expect(xhr.requestHeaders['X-Session-Binding']).toBeUndefined()
    xhr.respond(200, { ok: true })

    await expect(promise).resolves.toMatchObject({ ok: true })
    expect(control.signal.removeEventListener).toHaveBeenCalledWith('abort', expect.any(Function))
  })

  it('keeps Bearer multipart fallback credential-free', async () => {
    const promise = api.uploadByLease(multipartLease, new File(['x'], 'x.txt'))
    const xhr = MockXMLHttpRequest.instances[0]
    expect(xhr.timeout).toBe(0)
    expect(xhr.withCredentials).toBe(false)
    expect(xhr.requestHeaders.Authorization).toBe('Bearer lease-secret')
    xhr.respond(200, { ok: true })
    await expect(promise).resolves.toMatchObject({ ok: true })
  })

  it('keeps recoverable-looking Bearer transfer 401s out of session recovery', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const dispatch = vi.spyOn(window, 'dispatchEvent')

    const multipart = api.uploadByLease(multipartLease, new File(['x'], 'multipart.txt'))
    MockXMLHttpRequest.instances[0].respond(401, { error: 'lease expired', code: 'session_idle_recoverable' })
    await expect(multipart).rejects.toMatchObject({ status: 401, code: 'session_idle_recoverable' })

    const raw = api.uploadByLease({
      lease: 'raw-lease',
      uploadUrl: multipartLease.uploadUrl,
      rawUploadUrl: rawLease.rawUploadUrl,
      expiresAt: 'later',
    }, new File(['x'], 'raw.txt'))
    MockXMLHttpRequest.instances[1].respond(401, { error: 'lease expired', code: 'session_idle_recoverable' })
    await expect(raw).rejects.toMatchObject({ status: 401, code: 'session_idle_recoverable' })

    expect(fetchMock).not.toHaveBeenCalled()
    expect(authExpiryCalls(dispatch)).toHaveLength(0)
    expect(routerMocks.replace).not.toHaveBeenCalled()
  })

  it('cleans listeners for network errors and aborts', async () => {
    const networkControl = controlledSignal()
    const networkPromise = api.uploadByLease(multipartLease, new File(['x'], 'x.txt'), { signal: networkControl.signal })
    MockXMLHttpRequest.instances[0].failNetwork()
    await expect(networkPromise).rejects.toMatchObject({ status: 0 })
    expect(networkControl.signal.removeEventListener).toHaveBeenCalledWith('abort', expect.any(Function))

    const abortControl = controlledSignal()
    const abortPromise = api.uploadByLease(rawLease, new File(['x'], 'x.txt'), { signal: abortControl.signal })
    abortControl.abort()
    await expect(abortPromise).rejects.toMatchObject({ aborted: true })
    expect(abortControl.signal.removeEventListener).toHaveBeenCalledWith('abort', expect.any(Function))
  })

  it('turns multipart and raw synchronous send failures into ApiError and cleans listeners', async () => {
    MockXMLHttpRequest.throwOnSend = new DOMException('bad state', 'InvalidStateError')
    const multipartControl = controlledSignal()
    const multipartPromise = api.uploadByLease(multipartLease, new File(['x'], 'x.txt'), { signal: multipartControl.signal })
    await expect(multipartPromise).rejects.toMatchObject({ status: 0, message: '上传请求无法发送。' })
    expect(multipartControl.signal.removeEventListener).toHaveBeenCalledWith('abort', expect.any(Function))

    const rawControl = controlledSignal()
    const rawPromise = api.uploadByLease(rawLease, new File(['x'], 'x.txt'), { signal: rawControl.signal })
    await expect(rawPromise).rejects.toBeInstanceOf(ApiError)
    await expect(rawPromise).rejects.toMatchObject({ status: 0, message: '上传请求无法发送。' })
    expect(rawControl.signal.removeEventListener).toHaveBeenCalledWith('abort', expect.any(Function))
  })
})
