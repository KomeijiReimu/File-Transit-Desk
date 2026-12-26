import type { FileEntry } from '@/types'

export const TEXT_LIMIT = 128 * 1024
export const IMAGE_LIMIT = 8 * 1024 * 1024
export const DOCUMENT_LIMIT = 4 * 1024 * 1024

export type PreviewKind = 'text' | 'image' | 'audio' | 'video' | 'document'
export type PreviewContent =
  | { kind: 'text'; text: string }
  | { kind: 'image'; blob: Blob }
  | { kind: 'audio' | 'video'; stream: string }

// 只允许被动格式。HTML、SVG、PDF、播放列表等既不嵌入文档，也不生成导航地址。
export function previewKind(entry: FileEntry): PreviewKind | null {
  if (entry.isDir || entry.symlink || (entry.type && entry.type !== 'file') || entry.selectable === false
    || entry.downloadable === false || entry.metadataKnown === false) return null
  const size = entry.size
  if (size == null || !Number.isSafeInteger(size) || size <= 0) return null
  if (/\.(txt|log|md|csv|tsv|json|yaml|yml|ini|toml)$/i.test(entry.name)) return size <= TEXT_LIMIT ? 'text' : null
  if (/\.(png|jpe?g|gif|webp)$/i.test(entry.name)) return size <= IMAGE_LIMIT ? 'image' : null
  if (/\.(docx|xlsx|pptx)$/i.test(entry.name)) return size <= DOCUMENT_LIMIT ? 'document' : null
  if (/\.(mp3|wav|m4a|ogg|oga|flac|opus)$/i.test(entry.name)) return 'audio'
  if (/\.(mp4|webm|ogv|m4v)$/i.test(entry.name)) return 'video'
  return null
}

function rasterMime(bytes: Uint8Array) {
  const prefix = String.fromCharCode(...bytes.subarray(0, 12))
  if (prefix.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png'
  if (prefix.startsWith('\xff\xd8\xff')) return 'image/jpeg'
  if (/^GIF8[79]a/.test(prefix)) return 'image/gif'
  if (prefix.startsWith('RIFF') && prefix.slice(8) === 'WEBP') return 'image/webp'
  throw new Error('invalid image')
}

// 即使服务端忽略 Range、缺失 Content-Length 或目录数据已过时，也不整包读取大文件。
async function readLimited(response: Response, limit: number, signal: AbortSignal) {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('missing body')
  try {
    const size = Number(response.headers.get('content-length') ?? limit)
    if (!Number.isSafeInteger(size) || size < 0 || size > limit) throw new Error('invalid length')
    const bytes = new Uint8Array(size)
    let length = 0
    while (true) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      if (length + value.byteLength > size) throw new Error('too large')
      bytes.set(value, length)
      length += value.byteLength
    }
    return bytes.subarray(0, length)
  } finally {
    await reader.cancel().catch(() => {})
  }
}

/** 仅接受登录态接口返回的相对票据路径，使用同源 /api 代理，禁止跳转及携带 Cookie。 */
export async function loadPreview(kind: Exclude<PreviewKind, 'document'>, url: string, signal: AbortSignal): Promise<PreviewContent> {
  if (!/^\/api\/files\/download-by-lease\?lease=[a-zA-Z0-9_%.-]+$/.test(url)) throw new Error('invalid lease')
  const media = kind === 'audio' || kind === 'video'
  const limit = kind === 'text' ? TEXT_LIMIT : IMAGE_LIMIT
  const response = await fetch(url, {
    signal, credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
    // 先探测分段支持。音视频内容交由原生播放器按需读取，绝不转成 Blob。
    headers: { Range: media ? 'bytes=0-0' : `bytes=0-${limit}` },
  })
  const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  if (!response.ok || /(?:html|svg|pdf|xml|mpegurl)/.test(mime || '')) {
    await response.body?.cancel()
    throw new Error('unsupported response')
  }
  if (media) {
    await response.body?.cancel()
    if (response.status !== 206 || !/^bytes 0-0\/[1-9]\d*$/.test(response.headers.get('content-range') || '')) {
      throw new Error('range unavailable')
    }
    return { kind, stream: url }
  }
  const bytes = await readLimited(response, limit, signal)
  if (kind === 'text') {
    if (bytes.includes(0)) throw new Error('binary data')
    return { kind, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
  }
  return { kind, blob: new Blob([bytes], { type: rasterMime(bytes) }) }
}
