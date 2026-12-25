import { afterEach, describe, expect, it, vi } from 'vitest'

function mockAccountAccess() {
  const request = vi.fn(async (url: string) => {
    switch (url) {
      case '/api/auth/me': return Response.json({ error: 'unauthorized' }, { status: 401 })
      case '/api/auth/options': return Response.json({ access: 'accounts', accountLoginEnabled: true, adminLoginEnabled: false })
      case '/api/auth/account-login': return Response.json({ authenticated: true, role: 'user', name: 'alice', sessionBinding: 'alice-session' })
      default: throw new Error(`Unexpected startup request: ${url}`)
    }
  })
  vi.stubGlobal('fetch', request)
  return request
}

describe('real module startup', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
    window.history.replaceState({}, '', '/')
  })

  it('preserves the original redirect during a cold login navigation and after signing in', async () => {
    vi.resetModules()
    window.history.replaceState({}, '', '/login?redirect=/chat')
    const request = mockAccountAccess()
    const { default: router, installAuthenticationRouteSync } = await import('@/router')
    const { accountLogin, setSessionRouteActive } = await import('@/auth')
    const stopSync = installAuthenticationRouteSync()
    try {
      await router.replace(router.options.history.location)
      await router.isReady()
      expect(router.currentRoute.value.query.redirect).toBe('/chat')
      await accountLogin('alice', 'secret')
      await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/chat'))
      expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/auth/me', '/api/auth/options', '/api/auth/account-login'])
    } finally {
      stopSync()
      // resetModules creates a new tab-like auth listener in the next test.
      // Retire this one before its successor publishes an anonymous session.
      setSessionRouteActive(false)
      router.options.history.destroy()
    }
  })

  it('evaluates and mounts the real auth-api-router entry cycle without reading authState in its TDZ', async () => {
    vi.resetModules()
    window.history.replaceState({}, '', '/login')
    document.body.innerHTML = '<div id="app"></div>'
    const request = mockAccountAccess()

    const mainModule = await import('@/main')
    const routerModule = await import('@/router')
    await routerModule.default.isReady()

    expect(document.querySelector('#app')?.innerHTML).not.toBe('')
    expect(routerModule.default.currentRoute.value.name).toBe('login')
    expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/auth/me', '/api/auth/options'])

    mainModule.stopAuthenticationRouteSync()
    mainModule.app.unmount()
  })
})
