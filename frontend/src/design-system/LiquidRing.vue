<script lang="ts">
// Bake the tube's nonlinear refraction once. Only the inexpensive wave and beam
// passes run per frame; separate instances share the same immutable source.
const side = 656
let source: HTMLCanvasElement | undefined
const colors = ['151368', '2a27bc', '4d3ef3', '517bff', '899dff', 'a5dafe', 'e9efff', 'ffffff']
  .map(hex => hex.match(/../g)!.map(component => parseInt(component, 16)))

function opticalSurface() {
  if (source) return source
  const surface = document.createElement('canvas')
  surface.width = surface.height = side
  const ctx = surface.getContext('2d')
  if (!ctx) return
  const { sin, cos, hypot, atan2, asin, abs, exp, min, max, floor } = Math
  const band = (x: number, width: number) => exp(-x * x / (width * width))
  const image = ctx.createImageData(side, side)
  const pixels = image.data
  const accent = [70, -14, 0]
  for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
    const u = (x / side - .5) * 2.85, v = (y / side - .5) * 2.85
    const tx = .842 * u - .54 * v, ty = (.54 * u + .842 * v) / .74
    const a = atan2(ty, tx)
    const radius = .955 + .073 * sin(3 * a + .67) - .026 * cos(2 * a)
    const width = .335 + .073 * cos(2 * a - 1.7) + .048 * sin(3 * a + .4)
    const q = (hypot(tx, ty) - radius) / width
    if (abs(q) >= 1) continue
    const phi = asin(q)
    const fold = phi + .42 * sin(2 * a + .5) + .27 * cos(3 * a - .7)
    const strip = fold + .15 * sin(5 * a - 2 * phi)
    const wave = sin(3 * a - 2.3 * phi)
    let light = .48 - .16 * cos(a + 1.1) + .15 * wave + .16 * sin(4.8 * fold - a)
    // Broad reflections, thin caustics, then two grazing highlights at the edges.
    light += .38 * band(strip - .31, .28) + .28 * band(fold + .77, .23)
    light -= .22 * band(fold - .84, .12) + .14 * band(strip + .22, .085)
    light += .31 * band(fold + .47, .045) + .52 * band(strip - .59, .028)
    light += .66 * band(q - .934, .044) + .71 * band(q + .932, .046)
    light += .41 * band(q + .83 + .068 * wave, .012) + .6 * band(q - .993, .01)
    light += .58 * band(phi - .35 - .4 * sin(a * 2.5), .05) * band(a + 1.36, .63)
    const intensity = max(0, min(6.999, light * 7))
    const k = floor(intensity), f = intensity - k
    const tint = max(0, sin(a * 2.4 + 2.9 * q)) * (1 - abs(light - .45))
    const i = (y * side + x) * 4
    for (let c = 0; c < 3; c++) {
      pixels[i + c] = colors[k][c] * (1 - f) + colors[k + 1][c] * f + accent[c] * tint
    }
    pixels[i + 3] = 255 * min(1, (1 - abs(q)) * 80) * (.9 + .09 * cos(3 * fold))
  }
  ctx.putImageData(image, 0, 0)
  source = surface
  return source
}
</script>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import './optics.css'

const props = defineProps<{ active?: boolean }>()
const lens = ref<HTMLCanvasElement>()
const painted = ref(false)
let dispose: (() => void) | undefined

onMounted(() => {
  const canvas = lens.value
  if (!canvas || typeof CanvasRenderingContext2D === 'undefined') return
  const ctx = canvas.getContext('2d')
  const surface = opticalSurface()
  if (!ctx || !surface) return
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)')
  let frame = 0, last = -Infinity, visible = true
  const paint = (now: number) => {
    if (document.hidden || !visible) return
    if (!reduce.matches) frame = requestAnimationFrame(paint)
    if (now - last < (props.active ? 64 : 32) && !reduce.matches) return
    last = now
    const t = reduce.matches ? 0 : now / 1250
    ctx.clearRect(0, 0, side, side)
    for (let y = 0; y < side; y += 2) {
      const dx = 12 * Math.sin(.012 * y + 1.65 * t) + 8 * Math.cos(.019 * y - .86 * t)
      const stretch = 14 * Math.sin(y * .016 - t)
      ctx.drawImage(surface, 0, y, side, 2, dx - stretch, y, side + 2 * stretch, 2)
    }
    ctx.globalCompositeOperation = 'source-atop'
    const beam = ctx.createLinearGradient(0, 30, side, 410)
    const shine = .49 + .34 * Math.sin(t * 1.32)
    beam.addColorStop(shine - .14, '#fff0')
    beam.addColorStop(shine, '#fff9')
    beam.addColorStop(shine + .02, '#ffffff55')
    beam.addColorStop(shine + .12, '#fff0')
    ctx.fillStyle = beam
    ctx.fillRect(0, 0, side, side)
    ctx.globalCompositeOperation = 'source-over'
    painted.value = true
  }
  function resume() { cancelAnimationFrame(frame); last = -Infinity; paint(performance.now()) }
  const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting
    resume()
  })
  observer?.observe(canvas)
  reduce.addEventListener('change', resume)
  document.addEventListener('visibilitychange', resume)
  function parallax(e: PointerEvent) {
    if (e.pointerType !== 'mouse' || reduce.matches || !visible || props.active) return
    canvas?.style.setProperty('translate', `${(e.clientX / innerWidth - .5) * 22}px ${(e.clientY / innerHeight - .5) * 15}px`)
  }
  window.addEventListener('pointermove', parallax, { passive: true })
  resume()
  dispose = () => {
    cancelAnimationFrame(frame)
    observer?.disconnect()
    reduce.removeEventListener('change', resume)
    document.removeEventListener('visibilitychange', resume)
    window.removeEventListener('pointermove', parallax)
  }
})
onBeforeUnmount(() => dispose?.())
</script>

<template>
  <div class="ft-optics" :class="{ lit: active }" aria-hidden="true">
    <div class="pool" /><div class="orbit"><i /></div><div class="orbit second" />
    <div class="lens" :class="{ fallback: !painted }"><canvas ref="lens" :width="side" :height="side" /></div>
    <b class="pearl one" /><b class="pearl two" /><b class="pearl three" /><b class="spark a" /><b class="spark b" />
  </div>
</template>

<style scoped>
.ft-optics { position: absolute; inset: 0; display: grid; place-items: center; pointer-events: none; container-type: size; }
.pool, .orbit, .lens, .pearl, .spark { position: absolute; }
.pool { width: 96%; height: 89%; border-radius: 50%; background: radial-gradient(ellipse, color-mix(in srgb, var(--ft-beam) 42%, transparent), transparent 65%); filter: blur(12px); }
.pool::after { content: ''; position: absolute; width: 64%; height: 9%; left: 18%; bottom: 1%; background: #493ce4; opacity: .36; border-radius: 50%; filter: blur(15px); animation: breathe 6s ease-in-out infinite alternate; }
.orbit { width: min(98cqw, 115cqh); aspect-ratio: 2.46; border: 1px solid color-mix(in srgb, var(--ft-brand) 18%, transparent); border-radius: 50%; transform: rotate(-23deg); box-shadow: 0 1px var(--ft-glint); }
.orbit.second { width: min(86cqw, 107cqh); aspect-ratio: 1.92; opacity: .66; border-style: dashed; transform: rotate(-39deg); }
.orbit i { position: absolute; inset: -1px; border-radius: inherit; border-top: 2px solid var(--ft-rim); clip-path: inset(0 50% 40% 0); }
.lens { width: min(99cqw, 105cqh); aspect-ratio: 1; animation: gather .72s var(--ft-ease); }
.lens canvas { display: block; width: 100%; height: 100%; animation: levitate 7.2s -1.75s ease-in-out infinite alternate; filter: drop-shadow(2px 16px 14px #493ce442); transition: translate .64s var(--ft-ease); }
.fallback::before { content: ''; position: absolute; inset: 18% 6%; border-radius: 50%; transform: rotate(-30deg); background: conic-gradient(#5a62f5, #e7ecff, #5642ed, #acd1ff, #3937c0, #aab9ff, #5a62f5); mask: radial-gradient(closest-side, transparent 55%, #000 56%); }
.pearl { width: 7.5%; aspect-ratio: 1; border-radius: 50%; border: 1px solid #ffffffb0; box-shadow: inset -2px -2px 4px #fff8, 0 7px 13px rgb(var(--ft-shadow-ink) / .2); background: radial-gradient(ellipse 36% 24% at 30% 16%, #fff, transparent 85%), radial-gradient(ellipse at 63% 78%, #ffffffb0, transparent 32%), radial-gradient(circle at 37% 42%, transparent 8%, var(--ft-beam) 37%, #493ce4 77%, #fff); animation: bob 6s ease-in-out infinite alternate; }
.one { left: 12%; top: 30%; }.two { right: 11%; bottom: 25%; width: 5.6%; animation-delay: -3.5s; }.three { left: 29%; bottom: 11%; width: 3%; animation-delay: -1.2s; }
.spark { width: 5.3%; aspect-ratio: 1; background: linear-gradient(145deg, var(--ft-edge), #8876ff); clip-path: polygon(50% 0, 62% 37%, 100% 50%, 62% 63%, 50% 100%, 38% 63%, 0 50%, 38% 37%); animation: glint 3.6s ease-in-out infinite alternate; }
.spark.a { left: 31%; top: 16%; }.spark.b { right: 17%; bottom: 16%; width: 3.5%; animation-delay: -2s; }
.lit .lens { transform: scale(1.28) rotate(25deg); opacity: .4; filter: blur(12px); animation: refract .72s var(--ft-ease) both; }
.lit .pearl { opacity: .67; }
@keyframes levitate { 0% { transform: translateY(-3%) rotate(-9deg) scale(.98); } 55% { transform: translateY(2%) rotate(2deg) scale(1.03); } 100% { transform: translateY(-1.5%) rotate(11deg) scale(.98); } }
@keyframes breathe { to { transform: scaleX(.76) translateY(-6px); opacity: .23; } }
@keyframes bob { to { transform: translate(10px, -18px) scale(1.12); } }
@keyframes glint { 0% { transform: rotate(-20deg) scale(.72); opacity: .58; } 100% { transform: rotate(13deg) scale(1.25); opacity: 1; } }
@keyframes refract { 0% { transform: scale(1); opacity: 1; filter: none; } 26% { transform: rotate(-18deg) scale(.82); filter: none; } 78% { transform: rotate(35deg) scale(1.48); opacity: .57; filter: blur(5px); } }
@keyframes gather { 0% { transform: rotate(28deg) scale(1.65); opacity: .3; filter: blur(16px); } 66% { transform: rotate(-8deg) scale(.93); filter: none; } }
@media (prefers-reduced-motion: reduce) { .ft-optics *, .pool::after { animation: none !important; transition: none !important; } }
</style>
