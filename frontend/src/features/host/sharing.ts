import type { Mode, Resource, Settings } from './control'

export function shareKind(item?: Resource) {
  if (item?.type === 'file' && item.allowDownload) return 'download'
  if (item?.type === 'directory' && item.allowUpload) return 'upload'
  return null
}

export function permissionLabel(item: Resource, mode: Mode) {
  if (mode === 'quick') {
    const kind = shareKind(item)
    if (!kind) return '不可分享'
    return kind === 'download' ? '文件下载' : '仅收件'
  }
  if (item.allowDownload && item.allowUpload) return '可下载、可上传'
  if (item.allowDownload) return '仅下载'
  return item.allowUpload ? '仅上传' : '无权限'
}

export function isAbsolutePath(path: string) {
  return /^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/.test(path)
}

export function pathName(path: string) {
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts[parts.length - 1] || ''
}

export function readOnlyFile(path: string, name = pathName(path)): Resource {
  return { id: '', name, type: 'file', path, allowDownload: true, allowUpload: false }
}

export function validAdminPassword(password: string) {
  const groups = [/\p{L}/u, /\p{N}/u, /[\p{P}\p{S}]/u]
  return Array.from(password.trim()).length >= 12 && groups.filter(re => re.test(password)).length >= 2
}

export function interfaceName(host: string) {
  if (host === '0.0.0.0') return '全部 IPv4 网卡'
  if (host === '::') return '全部 IPv6 网卡'
  return host === '127.0.0.1' || host === '::1' ? '仅本机' : host
}

export function localOrigin(candidate: string) {
  try {
    const url = new URL(candidate)
    if (/^https?:$/.test(url.protocol) && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash) {
      return url.origin
    }
  } catch { /* An unavailable interface is not a share target. */ }
  return ''
}

export function isLoopback(origin: string) {
  return /^https?:\/\/(?:127\.|localhost(?:[:/]|$)|\[::1\])/.test(origin)
}

export function boundOrigin(settings: Settings, addresses: string[]) {
  if (settings.host === '0.0.0.0' || settings.host === '::') return ''
  const host = settings.host.includes(':') ? `[${settings.host}]` : settings.host
  const bound = localOrigin(`http://${host}:${settings.port}`)
  return addresses.map(localOrigin).find(addr => addr && addr === bound) || ''
}
