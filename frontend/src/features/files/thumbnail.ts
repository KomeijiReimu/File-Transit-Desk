import { api } from '@/api'

export interface ThumbnailTarget {
  dirId: string
  path: string
  resourceVersion: string
  current: () => boolean
}

const byteLimit = 64 * 1024

// 只接收接口约定的规范 base64 和 JPEG 起止标志，不接受调用方提供的 URL 或 MIME。
export function jpegSource(value: unknown) {
  if (typeof value !== 'string' || value.length < 8 || value.length > Math.ceil(byteLimit / 3) * 4
    || value.length % 4 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(value)) return
  try {
    const bytes = atob(value)
    if (bytes.length > byteLimit || !bytes.startsWith('\xff\xd8\xff') || !bytes.endsWith('\xff\xd9') || btoa(bytes) !== value) return
    return `data:image/jpeg;base64,${value}`
  } catch { return }
}

interface Tile {
  target: ThumbnailTarget
  publish: (src?: string) => void
  visible: boolean
  controller?: AbortController
}

// 所有文件卡片共用观察器。离开可视范围即释放，不缓存不同位置或用户的图像。
const tiles = new Map<Element, Tile>()
// 仅排队当前视口中的卡片，限制实际并发而不是每屏张数。大屏首帧可同时出现多行图片。
const waiting = new Set<Tile>()
let observer: IntersectionObserver | undefined
let running = 0

function visiblePage() {
  return !document.hidden && document.visibilityState === 'visible'
}

function clear(tile: Tile) {
  tile.visible = false
  waiting.delete(tile)
  tile.controller?.abort()
  tile.controller = undefined
  tile.publish()
}

async function load(tile: Tile) {
  const controller = new AbortController()
  tile.controller = controller
  const { dirId, path, resourceVersion, current } = tile.target
  running++
  try {
    const result = await api.thumbnail(dirId, path, resourceVersion, controller.signal)
    if (tile.controller === controller && tile.visible && visiblePage() && current()) tile.publish(jpegSource(result.jpeg))
  } catch {
    // 缩略图不可用时保留类型图标，不自动读取原件。
  } finally {
    if (tile.controller === controller) tile.controller = undefined
    running--
    drain()
  }
}

function drain() {
  if (!visiblePage()) return
  for (const tile of waiting) {
    if (running >= 2) break
    waiting.delete(tile)
    if (tile.visible && tile.target.current()) void load(tile)
  }
}

function suspend() {
  observer?.disconnect()
  observer = undefined
  tiles.forEach(clear)
}

function resume() {
  if (!visiblePage()) return suspend()
  if (observer || !tiles.size) return
  const next = new IntersectionObserver(entries => {
    if (observer !== next || !visiblePage()) return
    for (const entry of entries) {
      const tile = tiles.get(entry.target)
      if (!tile) continue
      if (!entry.isIntersecting || entry.intersectionRatio <= 0) clear(tile)
      else if (!tile.visible) {
        tile.visible = true
        waiting.add(tile)
      }
    }
    drain()
  }, { threshold: [0, 0.001] })
  observer = next
  for (const element of tiles.keys()) next.observe(element)
}

export function observeThumbnail(element: Element, target: ThumbnailTarget, publish: Tile['publish']) {
  if (typeof IntersectionObserver !== 'function') return
  const tile: Tile = { target, publish, visible: false }
  tiles.set(element, tile)
  if (tiles.size === 1) {
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('pagehide', suspend)
    window.addEventListener('pageshow', resume)
    resume()
  } else observer?.observe(element)
  return () => {
    tiles.delete(element)
    observer?.unobserve(element)
    clear(tile)
    if (tiles.size) return
    suspend()
    document.removeEventListener('visibilitychange', resume)
    window.removeEventListener('pagehide', suspend)
    window.removeEventListener('pageshow', resume)
  }
}
