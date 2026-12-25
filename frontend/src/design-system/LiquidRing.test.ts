import { mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import LiquidRing from './LiquidRing.vue'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('defers refraction, suspends drawing under the QR and respects visibility and motion changes', async () => {
  const motion = Object.assign(new EventTarget(), { matches: false })
  vi.spyOn(window, 'matchMedia').mockReturnValue(motion as MediaQueryList)
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  vi.stubGlobal('IntersectionObserver', undefined)
  let next: FrameRequestCallback | undefined
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { next = cb; return 1 })
  vi.stubGlobal('cancelAnimationFrame', () => { next = undefined })
  // Make the bake budget deterministic: each resolution will take one tick.
  vi.spyOn(performance, 'now').mockReturnValue(0)
  const draw = vi.fn()
  const context = {
    drawImage: draw, clearRect() {}, fillRect() {}, putImageData() {},
    createImageData: (size: number) => ({ data: new Uint8ClampedArray(size * size * 4) }),
    createLinearGradient: () => ({ addColorStop() {} }),
  }
  vi.stubGlobal('CanvasRenderingContext2D', class {})
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D)
  function tick(time: number) {
    const cb = next
    next = undefined
    cb!(time)
  }

  const view = mount(LiquidRing, { props: { active: false } })
  expect(draw).not.toHaveBeenCalled()
  tick(0)
  expect(draw).toHaveBeenCalled()
  await view.setProps({ active: true })
  expect(view.find('.ft-optics.lit .lens').exists()).toBe(true)
  expect(next).toBeUndefined()
  await view.setProps({ active: false })
  tick(100)
  expect(view.get<HTMLCanvasElement>('canvas.surface').element.width).toBe(656)
  expect(next).toBeDefined()

  hidden.mockReturnValue(true)
  document.dispatchEvent(new Event('visibilitychange'))
  expect(next).toBeUndefined()
  hidden.mockReturnValue(false)
  document.dispatchEvent(new Event('visibilitychange'))
  expect(next).toBeDefined()
  motion.matches = true
  motion.dispatchEvent(new Event('change'))
  tick(200)
  expect(next).toBeUndefined()
  motion.matches = false
  motion.dispatchEvent(new Event('change'))
  expect(next).toBeDefined()
  view.unmount()
  expect(next).toBeUndefined()
})
