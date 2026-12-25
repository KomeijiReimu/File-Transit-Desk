import { onScopeDispose, ref } from 'vue'

export type Theme = 'auto' | 'light' | 'dark'
const storageKey = 'ftd-theme'

function preference(value: unknown): Theme {
  return value === 'dark' || value === 'light' ? value : 'auto'
}

function readPreference(): Theme {
  try {
    return preference(window.localStorage.getItem(storageKey))
  } catch {
    return 'auto'
  }
}

export const theme = ref<Theme>(readPreference())

function applyTheme() {
  const dark = theme.value === 'dark' || (theme.value === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches)
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#101324' : '#f2f5ff')
}

export function setTheme(value: Theme) {
  theme.value = preference(value)
  applyTheme()
  try {
    window.localStorage.setItem(storageKey, theme.value)
  } catch {
    // 隐私模式可能禁止存储，当前标签页仍可切换外观。
  }
}

// 只在应用根部订阅；登录、访客、工作台与本机控制台共享同一个偏好。
export function useThemeSync() {
  const system = window.matchMedia('(prefers-color-scheme: dark)')
  const onStorage = (event: StorageEvent) => {
    if (event.key !== storageKey && event.key !== null) return
    theme.value = preference(event.newValue)
    applyTheme()
  }
  applyTheme()
  system.addEventListener('change', applyTheme)
  window.addEventListener('storage', onStorage)
  onScopeDispose(() => {
    system.removeEventListener('change', applyTheme)
    window.removeEventListener('storage', onStorage)
  })
}
