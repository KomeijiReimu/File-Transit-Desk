import { enableAutoUnmount, mount } from '@vue/test-utils'
import { defineComponent, h, nextTick, onUnmounted } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const appMocks = vi.hoisted(() => ({
  route: { name: 'files', fullPath: '/files', params: { token: '' } },
  authState: undefined as any,
  logout: vi.fn(async () => {}),
  authenticationEpoch: vi.fn(() => 7),
  invalidateSessionSubject: vi.fn(() => true),
  useSessionActivity: vi.fn(),
  probeMounts: [] as string[],
  probeUnmounts: [] as string[],
  probeAPICalls: vi.fn(),
}))

vi.mock('vue-router', async () => {
  const { reactive } = await vi.importActual<typeof import('vue')>('vue')
  appMocks.route = reactive(appMocks.route)
  return { useRoute: () => appMocks.route }
})

vi.mock('@/auth', async () => {
  const { computed, reactive } = await vi.importActual<typeof import('vue')>('vue')
  const authState = reactive({
    ready: true,
    status: 'authenticated',
    authenticated: true,
    role: 'user',
    name: '访客',
    user: { authenticated: true, role: 'user', sessionBinding: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
  })
  appMocks.authState = authState
  return {
    authState,
    isAdmin: computed(() => authState.authenticated && authState.role === 'admin'),
    logout: appMocks.logout,
  }
})

vi.mock('@/useSessionActivity', () => ({ useSessionActivity: appMocks.useSessionActivity }))
vi.mock('@/components/TransferDock.vue', () => ({ default: { template: '<div data-transfer-dock />' } }))
vi.mock('@/authEpoch', () => ({
  authenticationEpoch: appMocks.authenticationEpoch,
  invalidateSessionSubject: appMocks.invalidateSessionSubject,
}))

import App from '@/App.vue'
import WorkspaceTabs from '@/components/WorkspaceTabs.vue'

enableAutoUnmount(afterEach)

const ProtectedProbe = defineComponent({
  setup() {
    const binding = appMocks.authState.user?.sessionBinding || ''
    appMocks.probeMounts.push(binding)
    let active = true
    const timer = window.setTimeout(() => {
      if (active) appMocks.probeAPICalls(binding)
    }, 50)
    onUnmounted(() => {
      active = false
      window.clearTimeout(timer)
      appMocks.probeUnmounts.push(binding)
    })
    return () => h('div', { 'data-router-view': '', 'data-binding': binding },
      appMocks.route.name === 'files' ? [h(WorkspaceTabs, { count: 3 })] : [])
  },
})

const global = {
  stubs: {
    RouterLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
    RouterView: ProtectedProbe,
  },
}

function setAuthenticated(binding = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', role: 'user' | 'admin' = 'user') {
  appMocks.authState.ready = true
  appMocks.authState.status = 'authenticated'
  appMocks.authState.authenticated = true
  appMocks.authState.role = role
  appMocks.authState.name = role === 'admin' ? '管理员' : '访客'
  appMocks.authState.user = { authenticated: true, role, sessionBinding: binding }
}

function clearProtectedSubject(status: 'unknown' | 'anonymous' | 'unavailable' = 'unknown') {
  appMocks.authState.ready = status !== 'unknown'
  appMocks.authState.status = status
  appMocks.authState.authenticated = false
  appMocks.authState.role = undefined
  appMocks.authState.name = undefined
  appMocks.authState.user = null
}

describe('workspace navigation and session isolation', () => {
  beforeEach(() => {
    appMocks.route.name = 'files'
    appMocks.route.fullPath = '/files'
    appMocks.route.params.token = ''
    setAuthenticated()
    appMocks.logout.mockClear()
    appMocks.authenticationEpoch.mockClear()
    appMocks.invalidateSessionSubject.mockClear()
    appMocks.probeMounts.length = 0
    appMocks.probeUnmounts.length = 0
    appMocks.probeAPICalls.mockClear()
  })

  afterEach(() => vi.useRealTimers())

  it.each(['upload', 'chat'])('names the visitor home link without implying read access on %s', async (name) => {
    appMocks.route.name = name
    appMocks.route.fullPath = `/${name}`
    Object.assign(appMocks.authState.user, { authMethod: 'visitor', visitorChat: true })
    const wrapper = mount(App, { global })
    expect(wrapper.get('.brand').attributes('aria-label')).toBe('文件传输台首页')
    expect(wrapper.get('.workspace-tabs a').text()).toBe('首页')
    expect(wrapper.get('.mobile-tabs a').text()).toBe('首页')
    expect(wrapper.get('.workspace-tabs').text()).not.toContain('共享文件')

    setAuthenticated('account-binding')
    await nextTick()
    expect(wrapper.get('.brand').attributes('aria-label')).toBe('回到文件浏览')
    expect(wrapper.get('.workspace-tabs a').text()).toBe('共享文件')
    expect(wrapper.get('.mobile-tabs a').text()).toBe('共享文件')
  })

  it('keeps the compact navigation and upload tasks outside the scrolling page, with the same route permissions', async () => {
    Object.assign(appMocks.authState.user, { authMethod: 'visitor', visitorChat: 'true' })
    const wrapper = mount(App, { global })
    const routes = () => wrapper.findAll('.mobile-tabs a').map(link => link.attributes('href'))
    expect(wrapper.get('.workspace-bottom').element.parentElement).toBe(wrapper.get('main').element.parentElement)
    expect(wrapper.find('main .workspace-bottom, main [data-transfer-dock]').exists()).toBe(false)
    expect(wrapper.find('.workspace-bottom [data-transfer-dock]').exists()).toBe(true)
    expect(wrapper.get('.mobile-tabs').attributes('aria-label')).toBe('主导航')
    expect(routes()).toEqual(['/files', '/upload'])
    appMocks.authState.user.visitorChat = true
    await nextTick()
    expect(routes()).toEqual(['/files', '/upload', '/chat'])

    wrapper.get('main').element.scrollTop = 120
    appMocks.route.name = 'upload'
    await nextTick()
    expect(wrapper.get('main').element.scrollTop).toBe(0)
    expect(wrapper.find('[data-transfer-dock]').exists()).toBe(false)
    expect(routes()).toEqual(['/files', '/upload', '/chat'])
    clearProtectedSubject()
    await nextTick()
    expect(wrapper.find('.workspace-bottom').exists()).toBe(false)
  })

  it('limits administrator navigation to the administrator role', async () => {
    const wrapper = mount(App, { global })
    expect(wrapper.findAll('.workspace-tabs')).toHaveLength(1)
    await wrapper.get('.settings-btn').trigger('click')
    expect(wrapper.findAllComponents(global.stubs.RouterLink).map((link) => link.props('to'))).toContain('/chat')
    expect(wrapper.findAllComponents(global.stubs.RouterLink).map((link) => link.props('to'))).not.toContain('/tokens')
    setAuthenticated('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'admin')
    await nextTick()
    expect(wrapper.findAllComponents(global.stubs.RouterLink).map((link) => link.props('to'))).toContain('/tokens')
    expect(wrapper.get('nav[aria-label="管理"]').text()).toContain('服务设置')
  })

  it.each(['open', 'password'])('limits %s visitors to files and their own transfers', async (access) => {
    Object.assign(appMocks.authState.user, { authMethod: 'visitor', access })
    appMocks.authState.name = '192.0.2.1'
    const wrapper = mount(App, { global })
    expect(wrapper.findAll('.workspace-tabs')).toHaveLength(1)
    expect(wrapper.get('.workspace-tabs small').text()).toBe('3')
    expect(wrapper.text()).not.toContain('192.0.2.1')
    expect(wrapper.find('.app-head nav').exists()).toBe(false)
    await wrapper.get('.guest-settings').trigger('click')
    const links = wrapper.findAllComponents(global.stubs.RouterLink).map(link => link.props('to'))
    expect([...new Set(links)]).toEqual(['/files', '/upload'])
    expect(wrapper.find('.workspace-logout').exists()).toBe(access === 'password')
    if (access === 'password') {
      await wrapper.get('.workspace-logout').trigger('click')
      expect(appMocks.logout).toHaveBeenCalledTimes(1)
    }
    appMocks.route.name = 'upload'
    appMocks.route.fullPath = '/upload'
    await nextTick()
    expect(wrapper.findAll('.workspace-tabs')).toHaveLength(1)
    expect(wrapper.get('.workspace-tabs').text()).not.toContain('交流')
    appMocks.route.name = 'chat'
    await nextTick()
    expect(wrapper.find('[data-router-view]').exists()).toBe(false)
  })

  it('shows the chat tab only for an opted-in visitor and drops prior content on session rotation', async () => {
    Object.assign(appMocks.authState.user, { authMethod: 'visitor', visitorChat: 'true' })
    const wrapper = mount(App, { global })
    expect(wrapper.get('.workspace-tabs').text()).not.toContain('交流')
    appMocks.authState.user.visitorChat = true
    await nextTick()
    expect(wrapper.get('.workspace-tabs').text()).toContain('交流')
    appMocks.route.name = 'chat'
    appMocks.route.fullPath = '/chat'
    await nextTick()
    expect(wrapper.get('.workspace-tabs').text()).toContain('交流')
    expect(wrapper.get('[data-router-view]').attributes('data-binding')).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
    expect(wrapper.find('nav[aria-label="管理"]').exists()).toBe(false)
    clearProtectedSubject()
    await nextTick()
    expect(wrapper.find('[data-router-view]').exists()).toBe(false)
    expect(wrapper.find('.workspace-tabs').exists()).toBe(false)
    setAuthenticated('visitor-binding-b')
    Object.assign(appMocks.authState.user, { authMethod: 'visitor', visitorChat: true })
    await nextTick()
    expect(wrapper.get('[data-router-view]').attributes('data-binding')).toBe('visitor-binding-b')
    appMocks.authState.user.visitorChat = false
    await nextTick()
    expect(wrapper.find('[data-router-view]').exists()).toBe(false)
    expect(wrapper.find('.workspace-tabs').exists()).toBe(false)
  })

  it('remounts chat when the same binding switches between account and visitor scopes', async () => {
    appMocks.route.name = 'chat'
    appMocks.route.fullPath = '/chat'
    const wrapper = mount(App, { global })
    Object.assign(appMocks.authState.user, { authMethod: 'visitor', visitorChat: true })
    await nextTick()
    expect(appMocks.probeUnmounts).toHaveLength(1)
    expect(appMocks.probeMounts).toHaveLength(2)
    appMocks.authState.role = 'admin'
    await nextTick()
    expect(wrapper.find('[data-router-view]').exists()).toBe(false)
    expect(wrapper.find('nav[aria-label="管理"]').exists()).toBe(false)
  })

  it('closes an expanded navigation menu after routing', async () => {
    const wrapper = mount(App, { global })
    await wrapper.get('.settings-btn').trigger('click')
    expect(wrapper.get('.settings-btn').attributes('aria-expanded')).toBe('true')
    expect(wrapper.get('dialog').element.open).toBe(true)
    appMocks.route.fullPath = '/upload'
    appMocks.route.name = 'upload'
    await nextTick()

    expect(wrapper.get('.settings-btn').attributes('aria-expanded')).toBe('false')
    expect(wrapper.get('dialog').element.open).toBe(false)
  })

  it('closes settings on native cancellation or a tap outside without triggering the page', async () => {
    const wrapper = mount(App, { global })
    const toggle = wrapper.get('.settings-btn')
    await toggle.trigger('click')
    await wrapper.get('dialog').trigger('cancel')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    await toggle.trigger('click')
    await wrapper.get('dialog').trigger('click')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(appMocks.logout).not.toHaveBeenCalled()
  })

  it.each(['share', 'login', 'control'])('keeps navigation off the public %s page', (name) => {
    appMocks.route.name = name
    appMocks.route.fullPath = name === 'share' ? '/share/token' : `/${name}`
    clearProtectedSubject()
    const wrapper = mount(App, { global })
    expect(wrapper.findAllComponents(global.stubs.RouterLink)).toHaveLength(0)
    expect(wrapper.find('[data-router-view]').exists()).toBe(true)
    expect(wrapper.find('[data-transfer-dock]').exists()).toBe(false)
    expect(wrapper.find('.mobile-tabs').exists()).toBe(false)
    expect(wrapper.find('.entry-theme').exists()).toBe(name !== 'control')
    expect(wrapper.find('.web-frame').exists()).toBe(name !== 'control')
  })

  it('replaces public share state only when the link token changes', async () => {
    appMocks.route.name = 'share'
    appMocks.route.params.token = 'first'
    appMocks.route.fullPath = '/share/first'
    mount(App, { global })
    appMocks.route.fullPath = '/share/first?ref=test'
    await nextTick()
    expect(appMocks.probeMounts).toHaveLength(1)
    appMocks.route.params.token = 'second'
    appMocks.route.fullPath = '/share/second'
    await nextTick()
    expect(appMocks.probeUnmounts).toHaveLength(1)
    expect(appMocks.probeMounts).toHaveLength(2)
  })

  it('shows the personal transfer dock outside its own page and only for a bound session', async () => {
    const wrapper = mount(App, { global })
    expect(wrapper.find('[data-transfer-dock]').exists()).toBe(true)
    appMocks.route.name = 'upload'
    await nextTick()
    expect(wrapper.find('[data-transfer-dock]').exists()).toBe(false)
    appMocks.route.name = 'transfers'
    setAuthenticated('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'admin')
    await nextTick()
    expect(wrapper.find('[data-transfer-dock]').exists()).toBe(true)
    clearProtectedSubject()
    await nextTick()
    expect(wrapper.find('[data-transfer-dock]').exists()).toBe(false)
  })

  it('shares persisted appearance across the shell and public views', async () => {
    const wrapper = mount(App, { global })
    await wrapper.get('.settings-btn').trigger('click')
    await wrapper.get('.theme-switch [aria-label="深色"]').trigger('click')
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(localStorage.getItem('ftd-theme')).toBe('dark')
    appMocks.route.name = 'login'
    await nextTick()
    expect(wrapper.get('.entry-theme [aria-label="深色"]').attributes('aria-pressed')).toBe('true')
    await wrapper.get('.entry-theme [aria-label="浅色"]').trigger('click')
    expect(document.documentElement.dataset.theme).toBe('light')
    await wrapper.get('.entry-theme [aria-label="跟随系统"]').trigger('click')
    expect(localStorage.getItem('ftd-theme')).toBe('auto')
    expect(document.documentElement.dataset.theme).toBe('light')
    localStorage.removeItem('ftd-theme')
  })

  it('lets the centralized auth-route synchronizer own logout navigation', async () => {
    const wrapper = mount(App, { global })
    await wrapper.get('.settings-btn').trigger('click')
    await wrapper.get('.workspace-logout').trigger('click')

    expect(appMocks.logout).toHaveBeenCalledTimes(1)
  })

  it.each(['unknown', 'anonymous', 'unavailable'] as const)('unmounts the protected route synchronously when auth becomes %s', async (status) => {
    vi.useFakeTimers()
    const wrapper = mount(App, { global })
    expect(appMocks.probeMounts).toEqual(['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'])

    clearProtectedSubject(status)
    await nextTick()

    expect(wrapper.find('[data-router-view]').exists()).toBe(false)
    expect(appMocks.probeUnmounts).toEqual(['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'])
    expect(wrapper.get('.workspace-logout').attributes('disabled')).toBeDefined()
    await vi.advanceTimersByTimeAsync(100)
    expect(appMocks.probeAPICalls).not.toHaveBeenCalled()
  })

  it('remounts a protected route for a new binding even when the role is unchanged', async () => {
    vi.useFakeTimers()
    const wrapper = mount(App, { global })
    const replacement = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

    setAuthenticated(replacement, 'user')
    await nextTick()

    expect(appMocks.probeMounts).toEqual(['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', replacement])
    expect(appMocks.probeUnmounts).toEqual(['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'])
    expect(wrapper.get('[data-router-view]').attributes('data-binding')).toBe(replacement)
    await vi.advanceTimersByTimeAsync(100)
    expect(appMocks.probeAPICalls).toHaveBeenCalledTimes(1)
    expect(appMocks.probeAPICalls).toHaveBeenCalledWith(replacement)
  })

  it('requests subject revalidation once when authenticated state has no binding, without looping while unknown', async () => {
    const wrapper = mount(App, { global })

    appMocks.authState.user = { authenticated: true, role: 'user', sessionBinding: '' }
    await nextTick()
    await nextTick()

    expect(wrapper.find('[data-router-view]').exists()).toBe(false)
    expect(appMocks.invalidateSessionSubject).toHaveBeenCalledTimes(1)
    expect(appMocks.invalidateSessionSubject).toHaveBeenCalledWith(7, undefined, 'session_subject_changed')

    appMocks.authState.status = 'unknown'
    await nextTick()
    expect(appMocks.invalidateSessionSubject).toHaveBeenCalledTimes(1)
  })
})
