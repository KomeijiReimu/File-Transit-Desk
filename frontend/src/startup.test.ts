import { afterEach, describe, expect, it, vi } from 'vitest'

describe('real module startup', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
    window.history.replaceState({}, '', '/')
  })

  it('preserves the original redirect during a cold login navigation and after signing in', async () => {
    vi.resetModules()
    window.history.replaceState({}, '', '/login?redirect=/chat')
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ error: 'unauthorized' }, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ authenticated: true, role: 'user', name: 'alice' })))
    const { default: router, installAuthenticationRouteSync } = await import('@/router')
    const { accountLogin } = await import('@/auth')
    const stopSync = installAuthenticationRouteSync()
    try {
      await router.replace(router.options.history.location)
      await router.isReady()
      expect(router.currentRoute.value.query.redirect).toBe('/chat')
      await accountLogin('alice', 'secret')
      await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/chat'))
    } finally {
      stopSync()
    }
  })

  it('evaluates and mounts the real auth-api-router entry cycle without reading authState in its TDZ', async () => {
    vi.resetModules()
    window.history.replaceState({}, '', '/login')
    document.body.innerHTML = '<div id="app"></div>'
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: 'unauthorized' }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    })))

    const mainModule = await import('@/main')
    const routerModule = await import('@/router')
    await routerModule.default.isReady()

    expect(document.querySelector('#app')?.innerHTML).not.toBe('')
    expect(routerModule.default.currentRoute.value.name).toBe('login')

    mainModule.stopAuthenticationRouteSync()
    mainModule.app.unmount()
  })
})
