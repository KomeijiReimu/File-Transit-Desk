import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const apiMocks = vi.hoisted(() => {
  class MockApiError extends Error {
    status: number

    constructor(message: string, status: number) {
      super(message)
      this.name = 'ApiError'
      this.status = status
    }
  }

  return {
    ApiError: MockApiError,
    me: vi.fn(),
    login: vi.fn(),
    accountLogin: vi.fn(),
    register: vi.fn(),
    authOptions: vi.fn(),
    adminLogin: vi.fn(),
    logout: vi.fn(),
  }
})

vi.mock('@/api', () => ({
  ApiError: apiMocks.ApiError,
  api: {
    me: apiMocks.me,
    login: apiMocks.login,
    accountLogin: apiMocks.accountLogin,
    register: apiMocks.register,
    authOptions: apiMocks.authOptions,
    adminLogin: apiMocks.adminLogin,
    logout: apiMocks.logout,
  },
}))

import { ApiError } from '@/api'
import { authState } from '@/auth'
import router, { installAuthenticationRouteSync } from '@/router'
import LoginView from '@/views/LoginView.vue'

function mountLogin() {
  return mount(LoginView, { attachTo: document.body, global: { plugins: [router] } })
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

function setUnavailable() {
  authState.ready = true
  authState.status = 'unavailable'
  authState.authenticated = false
  authState.role = undefined
  authState.name = undefined
  authState.user = null
}

describe('LoginView unavailable session state', () => {
  let stopSync: () => void

  beforeEach(async () => {
    apiMocks.me.mockReset()
    apiMocks.login.mockReset()
    apiMocks.accountLogin.mockReset()
    apiMocks.register.mockReset()
    apiMocks.authOptions.mockReset().mockResolvedValue({ accountLoginEnabled: true, registrationEnabled: true, registrationApprovalRequired: true, totpEnabled: true })
    apiMocks.adminLogin.mockReset()
    apiMocks.logout.mockReset()
    setUnavailable()
    await router.replace({ name: 'login', query: { unavailable: '1', redirect: '/config?section=storage' } })
    stopSync = installAuthenticationRouteSync()
  })

  afterEach(() => {
    stopSync()
    document.body.innerHTML = ''
  })

  it('shows the password change notice and returns to the requested chat on account login', async () => {
    authState.status = 'anonymous'
    await router.replace('/login?passwordChanged=1&redirect=/chat')
    apiMocks.accountLogin.mockResolvedValueOnce({ authenticated: true, role: 'user', name: 'alice' })
    const wrapper = mountLogin()
    await flushPromises()
    expect(wrapper.get('[role="status"]').text()).toContain('密码已修改，请使用新密码登录。')
    await wrapper.get('input[autocomplete="username"]').setValue('alice')
    await wrapper.get('input[type="password"]').setValue('secret')
    await wrapper.get('form').trigger('submit')
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/chat'))
    wrapper.unmount()
  })

  it('restores the existing session and safely returns to the requested page', async () => {
    apiMocks.me.mockResolvedValue({ authenticated: true, role: 'admin', name: 'restored-admin' })
    const wrapper = mountLogin()
    await flushPromises()
    expect(wrapper.find('form').exists()).toBe(false)
    expect(wrapper.find('input').exists()).toBe(false)

    await wrapper.get('button').trigger('click')
    await flushPromises()

    expect(apiMocks.me).toHaveBeenCalledTimes(1)
    expect(authState.status).toBe('authenticated')
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/config?section=storage'))
    wrapper.unmount()
  })

  it('prevents duplicate retries, exposes loading state, and keeps focus on retry after a server failure', async () => {
    const request = deferred<{ authenticated: boolean }>()
    apiMocks.me.mockReturnValue(request.promise)
    const wrapper = mountLogin()
    await flushPromises()

    const reconnect = wrapper.get('button')
    await reconnect.trigger('click')
    await wrapper.vm.$nextTick()
    expect(reconnect.attributes('disabled')).toBeDefined()
    expect(reconnect.attributes('aria-busy')).toBe('true')
    expect(wrapper.get('[aria-live="polite"]').text()).toBe('正在重新连接。')

    await reconnect.trigger('click')
    expect(apiMocks.me).toHaveBeenCalledTimes(1)

    request.reject(new ApiError('maintenance', 503))
    await flushPromises()

    expect(authState.status).toBe('unavailable')
    expect(router.currentRoute.value.name).toBe('login')
    expect(wrapper.find('[role="alert"]').exists()).toBe(true)
    expect(reconnect.attributes('disabled')).toBeUndefined()
    expect(document.activeElement).toBe(reconnect.element)
    expect(wrapper.get('[aria-live="polite"]').text()).toBe('')
    wrapper.unmount()
  })

  it('preserves retry focus if the login navigation frame runs after a failed reconnect', async () => {
    const destination = router.currentRoute.value.fullPath
    const frames: FrameRequestCallback[] = []
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => frames.push(callback))
    const wrapper = mountLogin()
    try {
      await router.replace('/share/focus-test')
      for (const frame of frames.splice(0)) frame(0)
      expect(document.activeElement).toBe(wrapper.get('[data-route-focus]').element)
      await router.replace(destination)
      await flushPromises()
      expect(frames.length).toBeGreaterThan(0)
      apiMocks.me.mockRejectedValueOnce(new ApiError('maintenance', 503))
      const reconnect = wrapper.get('button')
      await reconnect.trigger('click')
      await flushPromises()
      expect(document.activeElement).toBe(reconnect.element)
      for (const frame of frames.splice(0)) frame(0)
      expect(document.activeElement).toBe(reconnect.element)
      expect(router.currentRoute.value.fullPath).toBe(destination)
    } finally {
      raf.mockRestore()
      wrapper.unmount()
    }
  })

  it('switches naturally to the normal login form when the service explicitly returns 401', async () => {
    apiMocks.me.mockRejectedValue(new ApiError('unauthorized', 401))
    const wrapper = mountLogin()
    await flushPromises()

    await wrapper.get('button').trigger('click')
    await flushPromises()

    expect(authState.status).toBe('anonymous')
    expect(wrapper.find('form').exists()).toBe(true)
    expect(wrapper.find('input').exists()).toBe(true)
    expect(router.currentRoute.value.name).toBe('login')
    wrapper.unmount()
  })
})
