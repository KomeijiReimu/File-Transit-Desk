import { mount } from '@vue/test-utils'
import { defineComponent, effectScope, h, nextTick, ref } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setTheme, theme, useThemeSync } from './theme'
import { useGsapEntrance } from '@/useGsapEntrance'

const animation = vi.hoisted(() => ({ from: vi.fn(), scope: vi.fn(), revert: vi.fn() }))
vi.mock('gsap', () => ({ gsap: {
  from: animation.from,
  context: (play: () => void, scope: HTMLElement) => {
    animation.scope(scope)
    play()
    return { revert: animation.revert }
  },
} }))

function mediaPreference(initial: boolean) {
  const media = Object.assign(new EventTarget(), { matches: initial })
  vi.spyOn(window, 'matchMedia').mockReturnValue(media as MediaQueryList)
  return (matches: boolean) => {
    media.matches = matches
    media.dispatchEvent(new Event('change'))
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  setTheme('auto')
  localStorage.removeItem('ftd-theme')
})

describe('appearance preferences', () => {
  it('follows system changes only in auto mode and removes listeners with the app', () => {
    const change = mediaPreference(true)
    const scope = effectScope()
    scope.run(useThemeSync)
    const root = document.documentElement
    expect(root.dataset.theme).toBe('dark')
    setTheme('light')
    change(true)
    expect(root.dataset.theme).toBe('light')
    window.dispatchEvent(new StorageEvent('storage', { key: 'ftd-theme', newValue: 'auto' }))
    expect(theme.value).toBe('auto')
    expect(root.dataset.theme).toBe('dark')
    change(false)
    expect(root.dataset.theme).toBe('light')
    scope.stop()
    change(true)
    expect(root.dataset.theme).toBe('light')
  })

  it('still switches appearance if the browser blocks persistence', () => {
    vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => { throw new Error('storage disabled') })
    setTheme('dark')
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(theme.value).toBe('dark')
  })
})

describe('scoped entrance animation', () => {
  it('does not animate while reduced motion is active; reverts on refresh, preference change and disposal', async () => {
    const change = mediaPreference(true)
    const version = ref(1)
    const view = mount(defineComponent({
      setup() {
        const root = ref<HTMLElement | null>(null)
        useGsapEntrance(root, { refreshKey: () => version.value })
        return () => h('section', { ref: root }, [h('header', { 'data-motion': '' })])
      },
    }))
    expect(animation.from).not.toHaveBeenCalled()
    change(false)
    version.value++
    await nextTick()
    expect(animation.scope).toHaveBeenCalledWith(view.element)
    expect(animation.from).toHaveBeenCalledWith([view.get('header').element], expect.any(Object))
    version.value++
    await nextTick()
    expect(animation.revert).toHaveBeenCalledTimes(1)
    change(true)
    expect(animation.revert).toHaveBeenCalledTimes(2)
    change(false)
    version.value++
    await nextTick()
    view.unmount()
    expect(animation.revert).toHaveBeenCalledTimes(3)
  })
})
