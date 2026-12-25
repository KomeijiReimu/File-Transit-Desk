<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { authState, isAdmin, logout } from '@/auth'
import { authenticationEpoch, invalidateSessionSubject } from '@/authEpoch'
import AppIcon from '@/components/AppIcon.vue'
import TransferDock from '@/components/TransferDock.vue'
import ThemeSwitch from '@/design-system/ThemeSwitch.vue'
import { useThemeSync } from '@/design-system/theme'
import { useSessionActivity } from '@/useSessionActivity'

const route = useRoute()
useThemeSync()

const chromeless = computed(() => route.name === 'login' || route.name === 'share' || route.name === 'control')
const protectedSessionBinding = computed(() => authState.user?.sessionBinding?.trim() || '')
const protectedSubjectReady = computed(() => (
  authState.status === 'authenticated'
  && authState.authenticated
  && protectedSessionBinding.value !== ''
))
const displayName = computed(() => authState.name || (isAdmin.value ? '管理员' : '访客'))
const roleLabel = computed(() => (isAdmin.value ? '管理员' : '普通用户'))
const primaryLinks = [
  { to: '/files', icon: 'folder', label: '文件' },
  { to: '/upload', icon: 'transmit', label: '我的传输' },
  { to: '/chat', icon: 'message-circle', label: '交流' },
] as const
const adminLinks = [
  { to: '/tokens', icon: 'link', label: '分享链接' },
  { to: '/transfers', icon: 'pulse', label: '全站传输' },
  { to: '/audit', icon: 'history', label: '访问记录' },
  { to: '/users', icon: 'users', label: '用户管理' },
  { to: '/config', icon: 'sliders', label: '设置' },
] as const
const inSecondaryNav = computed(() => route.name === 'account' || adminLinks.some(({ to }) => route.path === to))
const mobileNavOpen = ref(false)
const mobileNavToggle = ref<HTMLButtonElement | null>(null)

function closeMobileNav() {
  if (!mobileNavOpen.value) return
  mobileNavOpen.value = false
  mobileNavToggle.value?.focus({ preventScroll: true })
}

function onSidebarBlur(event: FocusEvent) {
  if (event.relatedTarget instanceof Node && !(event.currentTarget as HTMLElement).contains(event.relatedTarget)) {
    mobileNavOpen.value = false
  }
}

watch([() => route.fullPath, protectedSessionBinding], () => { mobileNavOpen.value = false })

let missingBindingRevalidationRequested = false
watch(
  () => [authState.status, protectedSessionBinding.value] as const,
  ([status, binding]) => {
    if (binding) {
      missingBindingRevalidationRequested = false
      return
    }
    if (status === 'anonymous' || status === 'unavailable') {
      missingBindingRevalidationRequested = false
      return
    }
    if (status !== 'authenticated' || missingBindingRevalidationRequested) return
    missingBindingRevalidationRequested = true
    invalidateSessionSubject(authenticationEpoch(), undefined, 'session_subject_changed')
  },
  { flush: 'post', immediate: true },
)

// 在根组件统一挂载会话活跃监听，所有受保护页面共享同一套空闲保活策略。
useSessionActivity()

async function handleLogout() {
  if (!protectedSubjectReady.value) return
  await logout()
}
</script>

<template>
  <a class="skip-link" href="#main-content">跳到主要内容</a>
  <template v-if="chromeless">
    <ThemeSwitch v-if="route.name !== 'control'" class="entry-theme" />
    <RouterView :key="route.name === 'share' ? String(route.params?.token || '') : undefined" />
  </template>
  <main v-else-if="!route.name" id="main-content" class="launch-splash" tabindex="-1">
    <div class="state-block" role="status"><span class="loader" aria-hidden="true" />正在连接…</div>
  </main>
  <div v-else class="app-shell">
    <aside class="sidebar" @keydown.esc="closeMobileNav" @focusout="onSidebarBlur">
      <RouterLink class="brand" to="/files" aria-label="回到文件浏览">
        <img class="brand-mark" src="/workbench-mark.svg" width="40" height="40" alt="" aria-hidden="true" />
        <strong>文件传输台</strong>
      </RouterLink>

      <div v-if="mobileNavOpen" class="nav-scrim" aria-hidden="true" @click="closeMobileNav" />
      <nav id="main-navigation" class="nav-list primary-nav" aria-label="主导航">
        <RouterLink v-for="item in primaryLinks" :key="item.to" :to="item.to" @click="mobileNavOpen = false">
          <AppIcon class="nav-ico" :name="item.icon" />
          <span>{{ item.label }}</span>
        </RouterLink>
        <button
          ref="mobileNavToggle" class="mobile-nav-toggle" type="button" aria-controls="more-navigation"
          :aria-label="mobileNavOpen ? '收起菜单' : '更多选项'" :aria-current="inSecondaryNav ? 'true' : undefined"
          :aria-expanded="mobileNavOpen" :class="{ 'is-current': inSecondaryNav }"
          @click="mobileNavOpen = !mobileNavOpen"
        >
          <AppIcon :name="mobileNavOpen ? 'close' : 'more'" />
          <span>{{ mobileNavOpen ? '收起' : '更多' }}</span>
        </button>
      </nav>

      <div id="more-navigation" class="sidebar-extras" :class="{ 'is-open': mobileNavOpen }">
        <nav v-if="isAdmin" class="nav-list admin-nav" aria-label="管理">
          <span class="nav-section-label">管理</span>
          <RouterLink v-for="item in adminLinks" :key="item.to" :to="item.to" @click="mobileNavOpen = false">
            <AppIcon class="nav-ico" :name="item.icon" />
            <span>{{ item.label }}</span>
          </RouterLink>
        </nav>
        <div class="sidebar-profile">
          <RouterLink v-if="authState.user?.authMethod === 'account'" class="account-link" to="/account" @click="mobileNavOpen = false">
            <AppIcon name="user" />
            <span>账号设置</span>
          </RouterLink>
          <ThemeSwitch />
          <div class="sidebar-card">
            <span class="avatar" aria-hidden="true">{{ Array.from(displayName)[0] }}</span>
            <div class="meta">
              <strong :title="displayName">{{ displayName }}</strong>
              <small>{{ roleLabel }}</small>
            </div>
            <button class="full sidebar-logout" type="button" title="退出登录" aria-label="退出登录" :disabled="!protectedSubjectReady" @click="handleLogout">
              <AppIcon name="logout" :size="18" />
              <span>退出登录</span>
            </button>
          </div>
        </div>
      </div>
    </aside>

    <main id="main-content" class="content" tabindex="-1" data-route-focus>
      <RouterView
        v-if="protectedSubjectReady"
        :key="protectedSessionBinding"
      />
      <TransferDock v-if="protectedSubjectReady && route.name !== 'upload'" :key="`dock-${protectedSessionBinding}`" />
    </main>
  </div>
</template>
