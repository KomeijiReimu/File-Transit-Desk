<script lang="ts">
// Bake the same refraction at preview and native resolution, sharing each
// finished surface across mounts. Never put a partial scanline on screen.
const side = 656
const colors = ['151368', '2a27bc', '4d3ef3', '517bff', '899dff', 'a5dafe', 'e9efff', 'ffffff']
  .map(hex => hex.match(/../g)!.map(component => parseInt(component, 16)))

function shadeRows(pixels: Uint8ClampedArray, size: number, from: number, to: number) {
  const { sin, cos, sqrt, atan2, asin, abs, exp, min, max, floor } = Math
  const band = (x: number, width: number) => exp(-x * x / (width * width))
  const accent = [70, -14, 0]
  for (let y = from; y < to; y++) for (let x = 0; x < size; x++) {
    const u = (x / size - .5) * 2.85, v = (y / size - .5) * 2.85
    const tx = .842 * u - .54 * v, ty = (.54 * u + .842 * v) / .74
    const r2 = tx * tx + ty * ty
    if (r2 < .39 ** 2 || r2 > 1.52 ** 2) continue
    const a = atan2(ty, tx)
    const radius = .955 + .073 * sin(3 * a + .67) - .026 * cos(2 * a)
    const width = .335 + .073 * cos(2 * a - 1.7) + .048 * sin(3 * a + .4)
    const q = (sqrt(r2) - radius) / width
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
    const i = (y * size + x) * 4
    for (let c = 0; c < 3; c++) {
      pixels[i + c] = colors[k][c] * (1 - f) + colors[k + 1][c] * f + accent[c] * tint
    }
    pixels[i + 3] = 255 * min(1, (1 - abs(q)) * 80) * (.9 + .09 * cos(3 * fold))
  }
}

function* opticalSurface(size: number, rows: number) {
  const surface = document.createElement('canvas')
  surface.width = surface.height = size
  const ctx = surface.getContext('2d')
  if (!ctx) return
  const image = ctx.createImageData(size, size)
  for (let y = 0; y < size; y += rows) {
    if (y) yield
    shadeRows(image.data, size, y, Math.min(y + rows, size))
  }
  ctx.putImageData(image, 0, 0)
  return surface
}

// Paint a genuine first frame before yielding. Only the small preview (less
// than 5% of the full texture's pixels) is synchronous on the first mount.
const preview = opticalSurface(144, 144)
const detail = opticalSurface(side, 8)
let source: HTMLCanvasElement | undefined
let complete = false

function advanceSurface() {
  const pass = source ? detail : preview
  const deadline = performance.now() + 4
  do {
    const result = pass.next()
    if (result.done) {
      source = result.value ?? source
      complete = pass === detail || !result.value
      break
    }
  } while (performance.now() < deadline)
}

// Downsample once on resize, not once per animated frame. Keep the native
// texture for high-density displays and avoid scaling the thin highlights
// independently for each row of the animated wave.
function fitSurface(surface: HTMLCanvasElement, size: number) {
  if (size === surface.width) return surface
  const raster = document.createElement('canvas')
  raster.width = raster.height = size
  const ctx = raster.getContext('2d')
  if (!ctx) return surface
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(surface, 0, 0, size, size)
  return raster
}
</script>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import './optics.css'

const props = defineProps<{ active?: boolean }>()
const lens = ref<HTMLCanvasElement>()
const spill = ref<HTMLCanvasElement>()
const painted = ref(false)
const paused = ref(false)
let dispose: (() => void) | undefined

onMounted(() => {
  const canvas = lens.value
  if (!canvas || typeof CanvasRenderingContext2D === 'undefined') return
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)')
  let frame = 0, last = -Infinity, visible = true
  let target = side
  let texture: HTMLCanvasElement | undefined
  const paint = (now: number) => {
    if (paused.value) return
    if (!complete && (!props.active || !source)) advanceSurface()
    if (!source) {
      if (!complete) frame = requestAnimationFrame(paint)
      return
    }
    if (!props.active && (!complete || !reduce.matches)) frame = requestAnimationFrame(paint)
    const requested = Math.min(target, source.width)
    if (texture?.width !== requested) {
      texture = fitSurface(source, requested)
      canvas.width = canvas.height = texture.width
      // This small, downsampled copy is the diffuse light cast by the real
      // glass. Crossfade to it under the QR instead of animating a blur pass.
      const halo = spill.value?.getContext('2d')
      if (halo) {
        halo.imageSmoothingQuality = 'high'
        halo.clearRect(0, 0, 20, 20)
        halo.drawImage(source, 0, 0, 20, 20)
      }
    } else if (now - last < 32 || (reduce.matches && last !== -Infinity)) return
    last = now
    const size = texture.width
    const t = reduce.matches ? 0 : now / 1250
    const scale = size / side
    ctx.clearRect(0, 0, size, size)
    for (let y = 0; y < size; y += 2) {
      const row = y / scale
      const dx = scale * (12 * Math.sin(.012 * row + 1.65 * t) + 8 * Math.cos(.019 * row - .86 * t))
      const stretch = scale * 14 * Math.sin(row * .016 - t)
      ctx.drawImage(texture, 0, y, size, 2, dx - stretch, y, size + 2 * stretch, 2)
    }
    ctx.globalCompositeOperation = 'source-atop'
    const beam = ctx.createLinearGradient(0, 30 * scale, size, 410 * scale)
    const shine = .49 + .34 * Math.sin(t * 1.32)
    beam.addColorStop(shine - .14, '#fff0')
    beam.addColorStop(shine, '#fff9')
    beam.addColorStop(shine + .02, '#ffffff55')
    beam.addColorStop(shine + .12, '#fff0')
    ctx.fillStyle = beam
    ctx.fillRect(0, 0, size, size)
    ctx.globalCompositeOperation = 'source-over'
    painted.value = true
  }
  function resume() {
    cancelAnimationFrame(frame)
    paused.value = document.hidden || !visible
    if (reduce.matches || props.active) canvas?.style.removeProperty('translate')
    if (paused.value || (props.active && painted.value)) return
    last = -Infinity
    if (!painted.value) paint(performance.now())
    else frame = requestAnimationFrame(paint)
  }
  watch(() => props.active, resume)
  const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(([entry]) => {
    if (visible === entry.isIntersecting) return
    visible = entry.isIntersecting
    resume()
  })
  observer?.observe(canvas)
  const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(([entry]) => {
    const pixels = entry.contentRect.width * (window.devicePixelRatio || 1)
    if (!pixels) return
    // Bucket the backing store so that resizing a window by one pixel doesn't
    // continuously reallocate both canvases.
    const next = Math.min(side, Math.max(192, Math.ceil(pixels / 32) * 32))
    if (target === next) return
    target = next
    resume()
  })
  resize?.observe(canvas)
  reduce.addEventListener('change', resume)
  document.addEventListener('visibilitychange', resume)
  function parallax(e: PointerEvent) {
    if (e.pointerType !== 'mouse' || reduce.matches || paused.value || props.active) return
    canvas?.style.setProperty('translate', `${(e.clientX / innerWidth - .5) * 22}px ${(e.clientY / innerHeight - .5) * 15}px`)
  }
  window.addEventListener('pointermove', parallax, { passive: true })
  resume()
  dispose = () => {
    cancelAnimationFrame(frame)
    observer?.disconnect()
    resize?.disconnect()
    reduce.removeEventListener('change', resume)
    document.removeEventListener('visibilitychange', resume)
    window.removeEventListener('pointermove', parallax)
  }
})
onBeforeUnmount(() => dispose?.())
</script>

<template>
  <div class="ft-optics" :class="{ lit: active, paused }" aria-hidden="true">
    <div class="pool" /><div class="orbit"><i /></div><div class="orbit second" />
    <div class="lens" :class="{ fallback: !painted }">
      <canvas ref="lens" class="surface" />
      <canvas ref="spill" class="spill" width="20" height="20" />
    </div>
    <b class="pearl one" /><b class="pearl two" /><b class="pearl three" /><b class="spark a" /><b class="spark b" />
  </div>
</template>

<style scoped>
.ft-optics { position: absolute; inset: 0; display: grid; place-items: center; pointer-events: none; container-type: size; }
.pool, .orbit, .lens, .pearl, .spark { position: absolute; }
.pool { width: 96%; height: 89%; border-radius: 50%; background: radial-gradient(ellipse, color-mix(in srgb, var(--ft-beam) 39%, transparent), transparent 70%); }
.pool::after { content: ''; position: absolute; width: 84%; height: 26%; left: 8%; bottom: -7%; background: radial-gradient(ellipse closest-side, #493ce4, #493ce481 52%, transparent); opacity: .29; animation: breathe 6s ease-in-out infinite alternate; }
.orbit { width: min(98cqw, 115cqh); aspect-ratio: 2.46; border: 1px solid color-mix(in srgb, var(--ft-brand) 18%, transparent); border-radius: 50%; transform: rotate(-23deg); box-shadow: 0 1px var(--ft-glint); }
.orbit.second { width: min(86cqw, 107cqh); aspect-ratio: 1.92; opacity: .66; border-style: dashed; transform: rotate(-39deg); }
.orbit i { position: absolute; inset: -1px; border-radius: inherit; border-top: 2px solid var(--ft-rim); clip-path: inset(0 50% 40% 0); }
.lens { width: min(99cqw, 105cqh); aspect-ratio: 1; animation: gather .72s var(--ft-ease); }
.lens canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
.surface { z-index: 1; animation: levitate 7.2s -1.75s ease-in-out infinite alternate; transition: translate .64s var(--ft-ease), opacity .25s; }
.spill { opacity: .23; transform: translateY(5%); transition: opacity .34s; }
.fallback::before { content: ''; position: absolute; inset: 18% 6%; border-radius: 50%; transform: rotate(-30deg); background: conic-gradient(#5a62f5, #e7ecff, #5642ed, #acd1ff, #3937c0, #aab9ff, #5a62f5); mask: radial-gradient(closest-side, transparent 55%, #000 56%); }
.pearl { width: 7.5%; aspect-ratio: 1; border-radius: 50%; border: 1px solid #ffffffb0; box-shadow: inset -2px -2px 4px #fff8, 0 7px 13px rgb(var(--ft-shadow-ink) / .2); background: radial-gradient(ellipse 36% 24% at 30% 16%, #fff, transparent 85%), radial-gradient(ellipse at 63% 78%, #ffffffb0, transparent 32%), radial-gradient(circle at 37% 42%, transparent 8%, var(--ft-beam) 37%, #493ce4 77%, #fff); animation: bob 6s ease-in-out infinite alternate; }
.one { left: 12%; top: 30%; }.two { right: 11%; bottom: 25%; width: 5.6%; animation-delay: -3.5s; }.three { left: 29%; bottom: 11%; width: 3%; animation-delay: -1.2s; }
.spark { width: 5.3%; aspect-ratio: 1; background: linear-gradient(145deg, var(--ft-edge), #8876ff); clip-path: polygon(50% 0, 62% 37%, 100% 50%, 62% 63%, 50% 100%, 38% 63%, 0 50%, 38% 37%); animation: glint 3.6s ease-in-out infinite alternate; }
.spark.a { left: 31%; top: 16%; }.spark.b { right: 17%; bottom: 16%; width: 3.5%; animation-delay: -2s; }
.lit .lens { transform: scale(1.28) rotate(25deg); animation: refract .72s var(--ft-ease); }
.lit .surface { animation-play-state: paused; opacity: 0; visibility: hidden; transition: opacity .31s .34s, visibility 0s .65s; }
.lit .spill { opacity: .4; transition-delay: .31s; }
.lit .pearl { opacity: .67; }
.ft-optics.paused *, .paused .pool::after { animation-play-state: paused; }
@keyframes levitate { 0% { transform: translateY(-3%) rotate(-9deg) scale(.98); } 55% { transform: translateY(2%) rotate(2deg) scale(1.03); } 100% { transform: translateY(-1.5%) rotate(11deg) scale(.98); } }
@keyframes breathe { to { transform: scaleX(.76) translateY(-6px); opacity: .23; } }
@keyframes bob { to { transform: translate(10px, -18px) scale(1.12); } }
@keyframes glint { 0% { transform: rotate(-20deg) scale(.72); opacity: .58; } 100% { transform: rotate(13deg) scale(1.25); opacity: 1; } }
@keyframes refract { 0% { transform: scale(1); } 26% { transform: rotate(-18deg) scale(.82); } 78% { transform: rotate(35deg) scale(1.48); } }
@keyframes gather { 0% { transform: rotate(28deg) scale(1.65); opacity: .3; } 66% { transform: rotate(-8deg) scale(.93); } }
@media (prefers-reduced-motion: reduce) { .ft-optics *, .pool::after { animation: none !important; transition: none !important; } }
</style>
