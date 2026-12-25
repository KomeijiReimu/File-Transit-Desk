import { nextTick, watch } from 'vue'
import type { WatchStopHandle } from 'vue'
import { createRouter, createWebHistory } from 'vue-router'
import type { RouteLocationNormalized, RouteLocationRaw } from 'vue-router'
import { authState, prepareAccess, restoreSession, setSessionRouteActive } from '@/auth'
import { recordInitialNavigationActivity } from '@/sessionActivity'

const router = createRouter({
  history: createWebHistory(),
  scrollBehavior(to, from, savedPosition) {
    if (savedPosition) return savedPosition
    if (to.path === from.path) return false
    return { top: 0 }
  },
  routes: [
    { path: '/login', name: 'login', component: () => import('@/views/LoginView.vue'), meta: { public: true, title: '登录' } },
    { path: '/control', name: 'control', component: () => import('@/views/HostView.vue'), meta: { public: true, title: '控制台' } },
    {
      path: '/share/:token',
      name: 'share',
      component: () => import('@/views/ShareView.vue'),
      meta: { public: true, title: '临时分享' },
      props: true,
    },
    { path: '/', redirect: '/files' },
    { path: '/files', name: 'files', component: () => import('@/views/FilesView.vue'), meta: { title: '文件浏览' } },
    { path: '/upload', name: 'upload', component: () => import('@/views/UploadView.vue'), meta: { title: '我的传输' } },
    { path: '/chat', name: 'chat', component: () => import('@/views/ChatView.vue'), meta: { title: '在线交流' } },
    { path: '/account', name: 'account', component: () => import('@/views/AccountView.vue'), meta: { title: '账号设置' } },
    { path: '/users', name: 'users', component: () => import('@/views/UsersView.vue'), meta: { adminOnly: true, title: '用户管理' } },
    { path: '/tokens', name: 'tokens', component: () => import('@/views/TokensView.vue'), meta: { adminOnly: true, title: '分享链接' } },
    { path: '/transfers', name: 'transfers', component: () => import('@/views/TransfersView.vue'), meta: { adminOnly: true, title: '全站传输' } },
    { path: '/audit', name: 'audit', component: () => import('@/views/AuditView.vue'), meta: { adminOnly: true, title: '访问记录' } },
    { path: '/config', name: 'config', component: () => import('@/views/ConfigView.vue'), meta: { adminOnly: true, title: '设置' } },
    { path: '/:pathMatch(.*)*', redirect: '/files' },
  ],
})

router.afterEach(async (to, from, failure) => {
  if (failure) return
  const title = to.name === 'login' && authState.options?.access === 'password'
    ? '访问密码'
    : typeof to.meta.title === 'string' ? to.meta.title : '文件传输台'
  document.title = title === '文件传输台' ? title : `${title} · 文件传输台`
  if (to.name === from.name) return
  const previousFocus = document.activeElement
  await nextTick()
  const main = document.querySelector<HTMLElement>('[data-route-focus]')
  if (!main) return
  window.requestAnimationFrame(() => {
    // 仅在当前页面尚未接管焦点时兜底，不覆盖重连按钮、输入框或用户的新选择。
    const active = document.activeElement
    if (router.currentRoute.value !== to || !main.isConnected || main.contains(active)) return
    if (active && active !== document.body && active !== previousFocus) return
    main.focus({ preventScroll: true })
  })
})

let navigationGeneration = 0

export async function authNavigationGuard(to: RouteLocationNormalized) {
  const generation = ++navigationGeneration
  const sessionRoute = to.name === 'login' || !to.meta.public
  setSessionRouteActive(sessionRoute)
  if (!sessionRoute) return true
  // 首次进入受保护页面前先恢复会话，避免刷新后短暂闪到登录页。
  if (authState.status === 'unknown' || !authState.ready) {
    recordInitialNavigationActivity(typeof document !== 'undefined' && document.visibilityState === 'visible')
    await restoreSession()
    if (generation !== navigationGeneration) return false
  }
  if (authState.status === 'anonymous') await prepareAccess()

  // 等待入口配置时可能已切换到分享页或控制台，旧守卫不能再发起重定向。
  if (generation !== navigationGeneration) return false
  return authenticationRedirectForRoute(to) || true
}

router.beforeEach(authNavigationGuard)

type AuthenticationRoute = Pick<RouteLocationNormalized, 'name' | 'meta' | 'fullPath' | 'query'>

function safePostLoginRedirect(value: unknown) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return undefined
  if (/^\/login(?:[/?#]|$)/i.test(value)) return undefined
  return value
}

export function authenticationRedirectForRoute(to: AuthenticationRoute): RouteLocationRaw | undefined {
  // Unknown is deliberately fail-closed while /me is pending; routing waits
  // for an authenticated, anonymous or unavailable conclusion.
  if (authState.status === 'unknown') return undefined

  // Public pages other than login are independent of Cookie authentication changes.
  if (to.meta.public && to.name !== 'login') return undefined

  if (authState.status === 'unavailable') {
    if (to.name === 'login') {
      const redirect = safePostLoginRedirect(to.query.redirect) || '/files'
      if (to.query.unavailable === '1' && to.query.redirect === redirect) return undefined
      return { name: 'login', query: { ...to.query, unavailable: '1', redirect } }
    }
    return { name: 'login', query: { unavailable: '1', redirect: to.fullPath } }
  }

  if (authState.status === 'anonymous') {
    if (to.name === 'login') return undefined
    return { name: 'login', query: { redirect: to.fullPath } }
  }

  if (authState.status === 'authenticated') {
    if (to.name === 'login') return safePostLoginRedirect(to.query.redirect) || { name: 'files' }
    if (authState.user?.authMethod === 'visitor') {
      const chatAllowed = to.name === 'chat' && authState.role === 'user' && authState.user.visitorChat === true
      if (to.name !== 'files' && to.name !== 'upload' && !chatAllowed) return { name: 'files' }
    }
    // 管理页角色在其他标签页降级后，不能等待下一次手动导航。
    if (to.meta.adminOnly && authState.role !== 'admin') return { name: 'files' }
  }
  return undefined
}

let pendingAuthenticationTarget: string | undefined
let authenticationRouteSyncStop: WatchStopHandle | undefined
let authenticationRouteSyncOwners = 0

export async function synchronizeAuthenticationRoute() {
  const current = router.currentRoute.value
  // 首次导航由守卫处理，不能用尚未匹配的起始位置 / 覆盖原始目标。
  if (!current.matched.length) return
  const target = authState.status === 'anonymous' && authState.passwordChanged && !current.meta.public
    ? { name: 'login', query: { passwordChanged: '1' } }
    : authenticationRedirectForRoute(current)
  if (!target) return
  const targetPath = router.resolve(target).fullPath
  if (targetPath === current.fullPath || targetPath === pendingAuthenticationTarget) return
  pendingAuthenticationTarget = targetPath
  try {
    await router.replace(target)
  } catch {
    // Duplicate/cancelled navigations are expected when auth and route state
    // settle in the same tick; the next state transition will re-evaluate.
  } finally {
    if (pendingAuthenticationTarget === targetPath) pendingAuthenticationTarget = undefined
  }
}

// Installation is deliberately deferred until main.ts has finished evaluating
// the auth -> api -> router module cycle. watch() evaluates its getter during
// setup, so running it at router module scope would read authState in its ESM
// temporal dead zone.
export function installAuthenticationRouteSync() {
  authenticationRouteSyncOwners += 1
  if (!authenticationRouteSyncStop) {
    authenticationRouteSyncStop = watch(
      () => [authState.status, authState.role, authState.ready, authState.user?.authMethod, authState.user?.visitorChat] as const,
      () => { void synchronizeAuthenticationRoute() },
      { flush: 'post' },
    )
  }

  let released = false
  return () => {
    if (released) return
    released = true
    authenticationRouteSyncOwners = Math.max(0, authenticationRouteSyncOwners - 1)
    if (authenticationRouteSyncOwners !== 0 || !authenticationRouteSyncStop) return
    authenticationRouteSyncStop()
    authenticationRouteSyncStop = undefined
    pendingAuthenticationTarget = undefined
  }
}

export default router
