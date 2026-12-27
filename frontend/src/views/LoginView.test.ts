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
    visit: vi.fn(),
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
    visit: apiMocks.visit,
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
  authState.options = null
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
    apiMocks.visit.mockReset()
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

  const visitor = { authenticated: true, authMethod: 'visitor', role: 'user', name: '访客', sessionBinding: 'vvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvv' }

  it('offers only the access password, validates bytes and returns to the requested transfer page', async () => {
    authState.status = 'unknown'
    apiMocks.me.mockResolvedValueOnce({ authenticated: false })
    apiMocks.authOptions.mockResolvedValueOnce({ access: 'password', accountLoginEnabled: false })
    await router.replace('/upload')
    const wrapper = mountLogin()
    await flushPromises()
    expect(apiMocks.authOptions).toHaveBeenCalledTimes(1)
    expect(wrapper.findAll('input')).toHaveLength(1)
    expect(wrapper.text()).toContain('访问密码')
    expect(wrapper.text()).not.toMatch(/账号|登录|注册|管理员|验证码/)
    const input = wrapper.get('input[type="password"]')
    await wrapper.get('button[aria-label="显示密码"]').trigger('click')
    expect(input.attributes('type')).toBe('text')
    await wrapper.get('button[aria-label="隐藏密码"]').trigger('click')
    expect(input.attributes('type')).toBe('password')
    expect(wrapper.findAll('input')).toHaveLength(1)
    await wrapper.get('form').trigger('submit')
    expect(wrapper.get('[role="alert"]').text()).toContain('请输入密码')
    await input.setValue('汉'.repeat(342))
    await wrapper.get('form').trigger('submit')
    expect(wrapper.get('[role="alert"]').text()).toContain('1024 字节')
    expect(apiMocks.visit).not.toHaveBeenCalled()
    apiMocks.visit.mockRejectedValueOnce(new ApiError('Unauthorized', 401))
    await input.setValue('bad')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toContain('访问密码不正确')
    apiMocks.visit.mockResolvedValueOnce({ ...visitor, access: 'password' })
    await input.setValue('1234')
    await wrapper.get('form').trigger('submit')
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/upload'))
    expect(apiMocks.visit).toHaveBeenLastCalledWith('1234')
    expect(apiMocks.accountLogin).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('retries an interrupted open visit without ever rendering credentials', async () => {
    apiMocks.me.mockRejectedValue(new ApiError('unauthorized', 401))
    apiMocks.authOptions.mockResolvedValue({ access: 'open', accountLoginEnabled: false })
    apiMocks.visit.mockRejectedValueOnce(new ApiError('offline', 503)).mockResolvedValueOnce({ ...visitor, access: 'open' })
    const wrapper = mountLogin()
    await wrapper.get('button').trigger('click')
    await flushPromises()
    expect(wrapper.find('form').exists()).toBe(false)
    expect(wrapper.get('[role="alert"]').text()).toContain('仍无法连接服务')
    await wrapper.get('button').trigger('click')
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/files'))
    expect(apiMocks.visit).toHaveBeenCalledTimes(2)
    expect(wrapper.find('form').exists()).toBe(false)
    wrapper.unmount()
  })

  it('keeps account and TOTP login available when administrator login is disabled', async () => {
    authState.status = 'anonymous'
    apiMocks.authOptions.mockResolvedValueOnce({ access: 'accounts', accountLoginEnabled: true, adminLoginEnabled: false, totpEnabled: true })
    await router.replace('/login')
    const wrapper = mountLogin()
    expect(wrapper.findAll('[role="tab"]').map(tab => tab.attributes('data-mode'))).toEqual(['account', 'totp'])
    expect(wrapper.text()).not.toContain('管理员')
    await wrapper.get('[data-mode="account"]').trigger('keydown', { key: 'End' })
    expect(wrapper.findAll('input')).toHaveLength(1)
    await wrapper.get('input[autocomplete="one-time-code"]').setValue('012345')
    apiMocks.login.mockResolvedValueOnce({ authenticated: true, role: 'user', authMethod: 'totp' })
    await wrapper.get('form').trigger('submit')
    expect(apiMocks.login).toHaveBeenCalledWith('012345')
    expect(apiMocks.accountLogin).not.toHaveBeenCalled()
    expect(apiMocks.adminLogin).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/files'))
    wrapper.unmount()
  })

  it('clears a code when changing tabs and blocks stale TOTP submissions after it is disabled', async () => {
    authState.status = 'anonymous'
    await router.replace('/login')
    const wrapper = mountLogin()
    await wrapper.get('#login-tab-totp').trigger('click')
    await wrapper.get('#login-panel-totp input').setValue('12A456')
    await wrapper.get('form').trigger('submit')
    expect(wrapper.get('[role="alert"]').text()).toContain('6 位动态验证码')
    await wrapper.get('#login-tab-account').trigger('click')
    await wrapper.get('#login-tab-totp').trigger('click')
    const code = wrapper.get<HTMLInputElement>('#login-panel-totp input')
    expect(code.element.value).toBe('')
    await code.setValue('123456')
    authState.options!.totpEnabled = false
    await wrapper.get('form').trigger('submit')
    expect(apiMocks.login).not.toHaveBeenCalled()
    expect(wrapper.find('#login-tab-totp').exists()).toBe(false)
    expect(wrapper.get('#login-tab-account').attributes('aria-selected')).toBe('true')
    wrapper.unmount()
  })

  it('blocks a stale administrator form before rendering the updated account policy', async () => {
    authState.status = 'anonymous'
    apiMocks.authOptions.mockResolvedValueOnce({ access: 'accounts', accountLoginEnabled: true, adminLoginEnabled: true })
    await router.replace('/login')
    const wrapper = mountLogin()
    await wrapper.get('[data-mode="admin"]').trigger('click')
    await wrapper.get('input[autocomplete="username"]').setValue('admin')
    await wrapper.get('input[type="password"]').setValue('secret')
    authState.options!.adminLoginEnabled = false
    await wrapper.get('form').trigger('submit')
    expect(apiMocks.adminLogin).not.toHaveBeenCalled()
    expect(apiMocks.accountLogin).not.toHaveBeenCalled()
    expect(wrapper.find('[data-mode="admin"]').exists()).toBe(false)
    expect(wrapper.get('[data-mode="account"]').attributes('aria-selected')).toBe('true')
    expect(wrapper.get<HTMLInputElement>('input[type="password"]').element.value).toBe('')
    await wrapper.get('input[autocomplete="username"]').setValue('alice')
    await wrapper.get('input[type="password"]').setValue('1234')
    apiMocks.accountLogin.mockResolvedValueOnce({ authenticated: true, role: 'user', authMethod: 'account' })
    await wrapper.get('form').trigger('submit')
    expect(apiMocks.accountLogin).toHaveBeenCalledWith({ username: 'alice', password: '1234' })
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/files'))
    wrapper.unmount()
  })

  it.each([undefined, 'accounts'])('shows the password change notice and returns to chat for access=%s', async (access) => {
    authState.status = 'anonymous'
    apiMocks.authOptions.mockResolvedValueOnce({ access, accountLoginEnabled: true, registrationEnabled: true, totpEnabled: true })
    await router.replace('/login?passwordChanged=1&redirect=/chat')
    apiMocks.accountLogin.mockResolvedValueOnce({ authenticated: true, role: 'user', name: 'alice' })
    const wrapper = mountLogin()
    await flushPromises()
    expect(wrapper.get('[role="status"]').text()).toContain('密码已修改，请使用新密码登录。')
    expect(wrapper.find('[data-mode="admin"]').exists()).toBe(true)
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
