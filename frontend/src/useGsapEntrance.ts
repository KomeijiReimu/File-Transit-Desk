import { onBeforeUnmount, onMounted, type Ref, watch } from 'vue'
import { gsap } from 'gsap'

interface EntranceOptions {
  selector?: string
  refreshKey?: () => unknown
}

// 统一管理页面入场动效：只作用于组件根节点内部，并在卸载时彻底回收 GSAP 上下文。
export function useGsapEntrance(root: Ref<HTMLElement | null>, options: EntranceOptions = {}) {
  let ctx: gsap.Context | undefined
  const selector = options.selector || ':scope > .page-header, [data-motion]'
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')

  function reset() {
    ctx?.revert()
    ctx = undefined
  }

  function play() {
    reset()
    const scope = root.value
    if (!scope || reduced.matches) return
    const targets = Array.from(scope.querySelectorAll<HTMLElement>(selector))
    if (!targets.length) return
    ctx = gsap.context(() => {
      gsap.from(targets, {
        opacity: 0.55,
        y: 9,
        duration: 0.32,
        ease: 'power3.out',
        stagger: { each: 0.045, from: 'start' },
        clearProps: 'opacity,transform',
      })
    }, scope)
  }

  onMounted(() => {
    reduced.addEventListener('change', reset)
    play()
  })
  if (options.refreshKey) {
    watch(options.refreshKey, (key) => {
      if (key === '' || key === null || key === undefined || key === false) return
      play()
    }, { flush: 'post' })
  }
  onBeforeUnmount(() => {
    reduced.removeEventListener('change', reset)
    reset()
  })
}
