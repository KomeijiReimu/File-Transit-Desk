<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { authState, isAdmin, logout } from '@/auth'
import { authenticationEpoch, invalidateSessionSubject } from '@/authEpoch'
import AppIcon from '@/components/AppIcon.vue'
import TransferDock from '@/components/TransferDock.vue'
import WorkspaceTabs from '@/components/WorkspaceTabs.vue'
import LightField from '@/design-system/LightField.vue'
import ThemeSwitch from '@/design-system/ThemeSwitch.vue'
import { useThemeSync } from '@/design-system/theme'
import { useSessionActivity } from '@/useSessionActivity'

const route = useRoute()
useThemeSync()

const chromeless = computed(() => route.name === 'login' || route.name === 'share' || route.name === 'control')
const visitor = computed(() => authState.user?.authMethod === 'visitor')
const showLogout = computed(() => !visitor.value || authState.user?.access !== 'open')
const logoutLabel = computed(() => visitor.value ? '退出访问' : '退出登录')
const protectedSessionBinding = computed(() => authState.user?.sessionBinding?.trim() || '')
const visitorChat = computed(() => visitor.value && authState.role === 'user' && authState.user?.visitorChat === true)
const protectedSubjectReady = computed(() => (
  authState.status === 'authenticated'
  && authState.authenticated
  && protectedSessionBinding.value !== ''
  && (!visitor.value || route.name === 'files' || route.name === 'upload' || (route.name === 'chat' && visitorChat.value))
))
const displayName = computed(() => authState.name || authState.user?.username || (isAdmin.value ? '管理员' : ''))
const adminLinks = [
  { to: '/tokens', icon: 'link', label: '分享链接' },
  { to: '/transfers', icon: 'pulse', label: '全站传输' },
  { to: '/audit', icon: 'history', label: '访问记录' },
  { to: '/users', icon: 'users', label: '用户管理' },
  { to: '/config', icon: 'sliders', label: '服务设置' },
] as const
const inSecondaryNav = computed(() => route.name === 'account' || adminLinks.some(({ to }) => route.path === to))
const settings = ref<HTMLDialogElement | null>(null)
const settingsOpen = ref(false)
const workspace = ref<HTMLElement | null>(null)

// 软键盘可能只改变可见区域。双指缩放时保留布局视口，让浏览器正常平移。
watch(workspace, (main, _, onCleanup) => {
  const frame = main?.closest<HTMLElement>('.web-frame')
  const viewport = window.visualViewport
  if (!main || !frame || !viewport) return
  const fitViewport = () => {
    const keyboard = viewport.scale === 1 && window.innerHeight - viewport.height > 90
    frame.classList.toggle('has-keyboard', keyboard)
    frame.style.setProperty('--workspace-height', keyboard ? `${viewport.height}px` : '')
    frame.style.setProperty('--workspace-offset', keyboard ? `${viewport.offsetTop}px` : '')
    // 浏览器可能在键盘弹出前就完成了聚焦滚动，只纠正仍被裁掉的输入框。
    const field = document.activeElement
    if (keyboard && field?.matches('input, textarea') && main.contains(field)) {
      const bounds = main.getBoundingClientRect()
      const box = field.getBoundingClientRect()
      if (box.bottom > bounds.bottom || box.top < bounds.top) field.scrollIntoView({ block: 'nearest' })
    }
  }
  fitViewport()
  viewport.addEventListener('resize', fitViewport)
  viewport.addEventListener('scroll', fitViewport)
  onCleanup(() => {
    viewport.removeEventListener('resize', fitViewport)
    viewport.removeEventListener('scroll', fitViewport)
    frame.classList.remove('has-keyboard')
    frame.style.removeProperty('--workspace-height')
    frame.style.removeProperty('--workspace-offset')
  })
}, { flush: 'post' })

watch([() => route.name, protectedSessionBinding], () => {
  if (workspace.value) workspace.value.scrollTop = 0
}, { flush: 'post' })

function openSettings() {
  settings.value?.showModal()
  settingsOpen.value = true
}

function closeSettings() {
  settings.value?.close()
  settingsOpen.value = false
}

watch([() => route.fullPath, protectedSessionBinding], closeSettings)

let missingBindingRevalidationRequested = false
watch(
  () => [authState.status, protectedSessionBinding.value, chromeless.value] as const,
  ([status, binding]) => {
    if (chromeless.value) return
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
  <RouterView v-if="route.name === 'control'" />
  <div v-else class="web-frame" :class="{ 'workspace-frame': route.name && !chromeless }">
    <LightField />
    <main v-if="!route.name" id="main-content" class="launch-splash" tabindex="-1">
      <div class="state-block" role="status"><span class="loader" aria-hidden="true" />正在连接…</div>
    </main>
    <div v-else class="app-shell" :class="{ 'visitor-shell': visitor, 'entry-shell': chromeless }" :data-page="route.name">
      <header class="app-head">
        <component :is="chromeless ? 'div' : 'RouterLink'" class="brand" v-bind="chromeless ? {} : { to: '/files', 'aria-label': visitor ? '文件传输台首页' : '回到文件浏览' }">
          <img class="brand-mark" src="/workbench-mark.svg" width="43" height="43" alt="" />
          <strong>文件传输台</strong>
        </component>
        <ThemeSwitch v-if="chromeless" class="entry-theme" />
        <div v-else class="head-actions">
          <span v-if="!visitor && displayName" class="account-name" :title="displayName"><AppIcon name="user" :size="17" /><span>{{ displayName }}</span></span>
          <button
            type="button" :class="[visitor ? 'guest-settings' : 'ghost-btn settings-btn', { 'is-current': inSecondaryNav }]"
            :aria-label="visitor ? '访客设置' : '设置'" aria-haspopup="dialog" aria-controls="workspace-settings"
            :aria-expanded="settingsOpen" @click="openSettings"
          >
            <AppIcon :name="visitor ? 'user' : 'sliders'" :size="visitor ? 17 : 19" />
            {{ visitor ? '访客' : '设置' }}
          </button>
        </div>
      </header>

      <RouterView v-if="chromeless" :key="route.name === 'share' ? String(route.params?.token || '') : undefined" />
      <template v-else>
        <main id="main-content" ref="workspace" class="content ft-glass" tabindex="-1" data-route-focus>
          <!-- FilesView places the same navigation below its destination and send action. -->
          <WorkspaceTabs v-if="protectedSubjectReady && route.name !== 'files'" :home-link="visitor" />
          <RouterView v-if="protectedSubjectReady" :key="route.name === 'chat' && visitorChat ? `visitor-chat-${protectedSessionBinding}` : protectedSessionBinding" />
        </main>

        <div v-if="protectedSubjectReady" class="workspace-bottom">
          <TransferDock v-if="route.name !== 'upload'" :key="`dock-${protectedSessionBinding}`" />
          <nav class="mobile-tabs ft-glass" aria-label="主导航">
            <RouterLink to="/files"><AppIcon name="folder" />{{ visitor ? '首页' : '共享文件' }}</RouterLink>
            <RouterLink to="/upload"><AppIcon name="upload" />上传</RouterLink>
            <RouterLink v-if="!visitor || visitorChat" to="/chat"><AppIcon name="message-circle" />交流</RouterLink>
          </nav>
        </div>

        <dialog
          id="workspace-settings" ref="settings" class="workspace-settings" aria-labelledby="settings-heading"
          @click.self="closeSettings" @cancel.prevent="closeSettings" @close="settingsOpen = false"
        >
          <div class="settings-body">
            <div class="settings-heading">
              <h2 id="settings-heading">{{ visitor ? '访客设置' : '设置' }}</h2>
              <button type="button" class="icon-btn" aria-label="关闭设置" autofocus @click="closeSettings"><AppIcon name="close" /></button>
            </div>
            <div v-if="!visitor && displayName" class="settings-identity">
              <span class="avatar" aria-hidden="true">{{ Array.from(displayName)[0] }}</span>
              <strong>{{ displayName }}</strong>
            </div>
            <nav v-if="isAdmin && !visitor" class="settings-group" aria-label="管理">
              <RouterLink v-for="item in adminLinks" :key="item.to" :to="item.to" @click="closeSettings">
                <AppIcon :name="item.icon" /><span>{{ item.label }}</span><AppIcon name="chevron-down" :size="17" />
              </RouterLink>
            </nav>
            <div v-if="!visitor && authState.user?.authMethod === 'account'" class="settings-group">
              <RouterLink to="/account" @click="closeSettings"><AppIcon name="user" /><span>账号设置</span><AppIcon name="chevron-down" :size="17" /></RouterLink>
            </div>
            <ThemeSwitch />
            <button v-if="showLogout" class="full ghost-btn danger workspace-logout" type="button" :disabled="!protectedSubjectReady" @click="handleLogout">
              <AppIcon name="logout" :size="18" />{{ logoutLabel }}
            </button>
          </div>
        </dialog>
      </template>
    </div>
  </div>
</template>
