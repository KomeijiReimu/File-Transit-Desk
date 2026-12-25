import type { RouteLocationNormalized } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

const routerApiMocks = vi.hoisted(() => {
  class MockApiError extends Error {
    status: number

    constructor(message: string, status: number) {
      super(message)
      this.status = status
    }
  }

  return {
    ApiError: MockApiError,
    me: vi.fn(),
    visit: vi.fn(),
    login: vi.fn(),
    adminLogin: vi.fn(),
    authOptions: vi.fn(),
    changePassword: vi.fn(),
    logout: vi.fn(),
  }
})

vi.mock('@/api', () => ({
  ApiError: routerApiMocks.ApiError,
  api: {
    me: routerApiMocks.me,
    visit: routerApiMocks.visit,
    login: routerApiMocks.login,
    adminLogin: routerApiMocks.adminLogin,
    authOptions: routerApiMocks.authOptions,
    changePassword: routerApiMocks.changePassword,
    logout: routerApiMocks.logout,
  },
}))

import { ApiError } from '@/api'
import { authState, changeAccountPassword, restoreSession } from '@/auth'
import router, { authNavigationGuard, installAuthenticationRouteSync } from '@/router'
import { acceptExternalAuthSyncEvent } from '@/authSync'
import { currentSessionBinding } from '@/authEpoch'
import { recentSessionActivity, resetSessionActivity } from '@/sessionActivity'

function target(overrides: Partial<RouteLocationNormalized> = {}) {
  return {
    name: 'files',
    meta: {},
    fullPath: '/files?path=docs',
    query: { path: 'docs' },
    ...overrides,
  } as RouteLocationNormalized
}

function resetColdStart() {
  authState.options = null
  authState.ready = false
  authState.status = 'unknown'
  authState.authenticated = false
  authState.passwordChanged = false
  authState.role = undefined
  authState.name = undefined
  authState.user = null
}

function setAuthenticated(role: 'user' | 'admin' = 'user') {
  authState.ready = true
  authState.status = 'authenticated'
  authState.authenticated = true
  authState.role = role
  authState.name = role
  authState.user = {
    authenticated: true,
    role,
    name: role,
    sessionBinding: role === 'admin'
      ? 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
      : 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  }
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

describe('router authentication guard', () => {
  let stopAuthenticationRouteSync: (() => void) | undefined

  beforeEach(async () => {
    routerApiMocks.me.mockReset()
    routerApiMocks.visit.mockReset()
    routerApiMocks.authOptions.mockReset().mockResolvedValue({ accountLoginEnabled: true, registrationEnabled: true, registrationApprovalRequired: true, totpEnabled: true })
    resetSessionActivity()
    resetColdStart()
    await router.replace('/share/router-test-reset')
    stopAuthenticationRouteSync = installAuthenticationRouteSync()
  })

  afterEach(() => stopAuthenticationRouteSync?.())

  const visitor = { authenticated: true, authMethod: 'visitor', role: 'user', name: '访客', access: 'open', sessionBinding: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }

  it.each([['/', '/files'], ['/files?path=docs', '/files?path=docs'], ['/upload', '/upload'], ['/login', '/files']])('opens %s without navigating through a login form', async (path, destination) => {
    routerApiMocks.me.mockRejectedValueOnce(new ApiError('unauthorized', 401))
    routerApiMocks.authOptions.mockResolvedValueOnce({ access: 'open', accountLoginEnabled: false })
    routerApiMocks.visit.mockResolvedValueOnce(visitor)
    const after = vi.fn()
    const remove = router.afterEach(after)
    try {
      await router.replace(path)
      expect(router.currentRoute.value.fullPath).toBe(destination)
      expect(after.mock.calls.map(([to]) => to.name)).not.toContain('login')
      expect(routerApiMocks.me).toHaveBeenCalledBefore(routerApiMocks.authOptions)
      expect(routerApiMocks.authOptions).toHaveBeenCalledBefore(routerApiMocks.visit)
      expect(routerApiMocks.visit).toHaveBeenCalledTimes(1)
      expect(routerApiMocks.visit).toHaveBeenCalledWith(undefined)
      expect(currentSessionBinding()).toBe(visitor.sessionBinding)
      expect(authState.user?.userId).toBeUndefined()
    } finally {
      remove()
    }
  })

  it('restores a visitor directly and restricts protected routes to files and transfers', async () => {
    routerApiMocks.me.mockResolvedValueOnce({ ...visitor, access: 'password' })
    await router.replace('/upload')
    expect(router.currentRoute.value.name).toBe('upload')
    for (const path of ['/account', '/chat', '/users', '/audit', '/config', '/tokens', '/transfers']) {
      await router.replace(path)
      expect(router.currentRoute.value.name).toBe('files')
    }
    expect(routerApiMocks.me).toHaveBeenCalledTimes(1)
    expect(routerApiMocks.authOptions).not.toHaveBeenCalled()
    expect(routerApiMocks.visit).not.toHaveBeenCalled()
  })

  it.each(['me', 'visit'])('allows visitor chat only for the authorized %s session and leaves on revocation', async (source) => {
    const enabled = { ...visitor, visitorChat: true }
    if (source === 'me') routerApiMocks.me.mockResolvedValueOnce(enabled)
    else {
      routerApiMocks.me.mockResolvedValueOnce({ authenticated: false })
      routerApiMocks.authOptions.mockResolvedValueOnce({ access: 'open', accountLoginEnabled: false })
      routerApiMocks.visit.mockResolvedValueOnce(enabled)
    }
    await router.replace('/chat')
    expect(router.currentRoute.value.name).toBe('chat')
    for (const name of ['account', 'users', 'audit', 'config', 'tokens', 'transfers']) {
      await expect(authNavigationGuard(target({ name }))).resolves.toEqual({ name: 'files' })
    }
    authState.user!.visitorChat = false
    await vi.waitFor(() => expect(router.currentRoute.value.name).toBe('files'))
  })

  it('does not trust a truthy visitor chat flag or an access option instead of the current subject', async () => {
    routerApiMocks.me.mockResolvedValueOnce({ authenticated: false })
    routerApiMocks.authOptions.mockResolvedValueOnce({ access: 'open', accountLoginEnabled: false, visitorChat: true })
    routerApiMocks.visit.mockResolvedValueOnce({ ...visitor, visitorChat: 'true' })
    await router.replace('/chat')
    expect(router.currentRoute.value.name).toBe('files')
  })

  it('does not start a visit after navigation to a public page while options are pending', async () => {
    const options = deferred<{ access: string }>()
    routerApiMocks.me.mockResolvedValueOnce({ authenticated: false })
    routerApiMocks.authOptions.mockReturnValueOnce(options.promise)
    const opening = router.replace('/files')
    await vi.waitFor(() => expect(routerApiMocks.authOptions).toHaveBeenCalledTimes(1))
    await router.replace('/share/another-token')
    options.resolve({ access: 'open' })
    await opening
    expect(routerApiMocks.visit).not.toHaveBeenCalled()
    expect(router.currentRoute.value.name).toBe('share')
  })

  it('redirects a same-role account to visitor switch away from chat', async () => {
    setAuthenticated()
    await router.replace('/chat')
    routerApiMocks.me.mockResolvedValueOnce(visitor)
    acceptExternalAuthSyncEvent({ id: 'router-external-visitor', reason: 'login' })
    await vi.waitFor(() => expect(router.currentRoute.value.name).toBe('files'))
    expect(authState.user?.authMethod).toBe('visitor')
  })

  it.each([
    ['network error', 0],
    ['server error', 503],
  ])('routes a cold-start %s through unavailable semantics and allows retrying the original target', async (_label, status) => {
    routerApiMocks.me.mockRejectedValueOnce(new ApiError('temporary failure', status))

    await expect(authNavigationGuard(target())).resolves.toEqual({
      name: 'login',
      query: { unavailable: '1', redirect: '/files?path=docs' },
    })
    expect(authState.status).toBe('unavailable')

    routerApiMocks.me.mockResolvedValueOnce({ authenticated: true, role: 'user', name: 'restored' })
    await expect(restoreSession()).resolves.toMatchObject({ restored: true, status: 'authenticated' })
    await expect(authNavigationGuard(target())).resolves.toBe(true)
  })

  it('uses normal anonymous semantics only for an explicit 401', async () => {
    routerApiMocks.me.mockRejectedValueOnce(new ApiError('unauthorized', 401))

    await expect(authNavigationGuard(target())).resolves.toEqual({
      name: 'login',
      query: { redirect: '/files?path=docs' },
    })
    expect(authState.status).toBe('anonymous')
    expect(authState.authenticated).toBe(false)
  })

  it.each([
    ['visible', true],
    ['hidden', false],
  ] as const)('grants initial navigation activity only when the cold page is %s', async (visibility, expected) => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(visibility)
    routerApiMocks.me.mockRejectedValueOnce(new ApiError('unauthorized', 401))

    await authNavigationGuard(target())

    expect(Boolean(recentSessionActivity())).toBe(expected)
  })

  it('keeps control public and labels the upload route as personal transfers', async () => {
    const control = router.resolve('/control')
    expect(control.name).toBe('control')
    expect(control.meta.public).toBe(true)
    await expect(authNavigationGuard(target({ name: control.name ?? undefined, meta: control.meta, fullPath: control.fullPath }))).resolves.toBe(true)
    expect(routerApiMocks.me).not.toHaveBeenCalled()
    expect(router.resolve('/upload').meta.title).toBe('我的传输')
  })

  it('keeps the password change notice instead of issuing a second generic login redirect', async () => {
    setAuthenticated('user')
    await router.replace('/account')
    const replace = vi.spyOn(router, 'replace')
    routerApiMocks.changePassword.mockResolvedValueOnce({ ok: true })
    await changeAccountPassword({ currentPassword: 'old', newPassword: 'new' })
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/login?passwordChanged=1'))
    expect(replace).toHaveBeenCalledTimes(1)
  })

  it('requires a session for account and reserves users for administrators', async () => {
    const [account, users] = ['/account', '/users'].map((path) => {
      const { name, meta, fullPath, query } = router.resolve(path)
      return target({ name: name ?? undefined, meta, fullPath, query })
    })
    authState.status = 'anonymous'
    authState.ready = true
    await expect(authNavigationGuard(account)).resolves.toEqual({ name: 'login', query: { redirect: '/account' } })
    setAuthenticated('user')
    await expect(authNavigationGuard(account)).resolves.toBe(true)
    await expect(authNavigationGuard(users)).resolves.toEqual({ name: 'files' })
    setAuthenticated('admin')
    await expect(authNavigationGuard(users)).resolves.toBe(true)
  })

  it('keeps a protected route fail-closed while external logout revalidates, then redirects anonymous to login', async () => {
    setAuthenticated('user')
    await router.replace('/chat')
    const pending = deferred<never>()
    routerApiMocks.me.mockReturnValueOnce(pending.promise)

    expect(acceptExternalAuthSyncEvent({ id: 'router-external-logout', reason: 'logout' })).toBe(true)
    expect(authState.status).toBe('unknown')
    expect(authState.user).toBeNull()
    expect(router.currentRoute.value.fullPath).toBe('/chat')

    pending.reject(new ApiError('unauthorized', 401))
    await vi.waitFor(() => {
      expect(authState.status).toBe('anonymous')
      expect(router.currentRoute.value.name).toBe('login')
      expect(router.currentRoute.value.query.redirect).toBe('/chat')
    })
  })

  it.each([
    ['/login?redirect=/chat', '/chat'],
    ['/login', '/files'],
  ])('leaves login for the restored external subject using %s', async (loginPath, expected) => {
    authState.ready = true
    authState.status = 'anonymous'
    await router.replace(loginPath)
    routerApiMocks.me.mockResolvedValueOnce({
      authenticated: true,
      role: 'user',
      name: 'external-user',
      sessionBinding: 'cccccccccccccccccccccccccccccccc',
    })

    expect(acceptExternalAuthSyncEvent({ id: `router-external-login-${expected}`, reason: 'login' })).toBe(true)
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe(expected))
    expect(authState.status).toBe('authenticated')
  })

  it('redirects an admin-only route immediately when external revalidation downgrades the role', async () => {
    setAuthenticated('admin')
    await router.replace('/config')
    routerApiMocks.me.mockResolvedValueOnce({
      authenticated: true,
      role: 'user',
      name: 'ordinary-user',
      sessionBinding: 'dddddddddddddddddddddddddddddddd',
    })

    expect(acceptExternalAuthSyncEvent({ id: 'router-role-downgrade', reason: 'subject_changed' })).toBe(true)
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/files'))
    expect(authState.role).toBe('user')
  })

  it('routes failed external revalidation to unavailable login state', async () => {
    setAuthenticated('user')
    await router.replace('/chat')
    routerApiMocks.me.mockRejectedValueOnce(new ApiError('offline', 503))

    expect(acceptExternalAuthSyncEvent({ id: 'router-external-unavailable', reason: 'subject_changed' })).toBe(true)
    await vi.waitFor(() => {
      expect(authState.status).toBe('unavailable')
      expect(router.currentRoute.value.name).toBe('login')
      expect(router.currentRoute.value.query.unavailable).toBe('1')
      expect(router.currentRoute.value.query.redirect).toBe('/chat')
    })
  })

  it.each(['/share/public-token', '/control'])('does not probe or create sessions on %s even on external changes', async (path) => {
    setAuthenticated('admin')
    await router.replace(path)

    expect(acceptExternalAuthSyncEvent({ id: `router-public-logout-${path}`, reason: 'logout' })).toBe(true)
    await nextTick()
    expect(authState.status).toBe('unknown')
    expect(router.currentRoute.value.fullPath).toBe(path)
    expect(routerApiMocks.me).not.toHaveBeenCalled()
    expect(routerApiMocks.authOptions).not.toHaveBeenCalled()
    expect(routerApiMocks.visit).not.toHaveBeenCalled()
  })

  it('keeps repeated route-sync installation single-watcher and cleanup-safe', async () => {
    setAuthenticated('user')
    await router.replace('/chat')
    const replace = vi.spyOn(router, 'replace')
    const releaseSecondOwner = installAuthenticationRouteSync()
    try {
      authState.user = null
      authState.authenticated = false
      authState.role = undefined
      authState.status = 'anonymous'
      authState.ready = true

      await vi.waitFor(() => expect(router.currentRoute.value.name).toBe('login'))
      expect(replace).toHaveBeenCalledTimes(1)
    } finally {
      releaseSecondOwner()
    }
  })
})
