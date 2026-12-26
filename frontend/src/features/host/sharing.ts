import { isResourcePathText } from '@/utils/resourcePath'
import { isLoopbackAddress } from '@/utils/shareAddress'
import type { HostState, Mode, Resource, Settings } from './control'

export function shareKind(item?: Resource) {
  if (item?.disabled || item?.accountAccess?.mode === 'selected') return null
  if (item?.type === 'file' && item.allowDownload) return 'download'
  if (item?.type === 'directory' && item.allowUpload) return 'upload'
  return null
}

export function permissionLabel(item: Resource, _mode?: Mode) {
  if (item.allowDownload && item.allowUpload) return '允许上传和下载'
  if (item.allowDownload) return '只允许下载'
  return item.allowUpload ? '只允许上传' : '不允许访问'
}

export function restartNotice({ running, stopping, settings }: HostState) {
  if (!running || stopping) return ''
  if (settings.access === 'accounts') return '共享服务将重启，其他设备需重新连接。'
  const messages = settings.visitorChat ? '本次共享的访客消息会清空，' : ''
  return `共享将重启，所有访客需重新连接。${messages}所有临时链接将失效。`
}

// Visitor additions, renames and restores are applied live. Account links
// persist across restarts, but a removed or changed grant is revoked on save.
export function resourceNotice(state: HostState, revokesAccess: boolean) {
  if (state.settings.access !== 'accounts') return revokesAccess ? restartNotice(state) : ''
  return restartNotice(state) + (revokesAccess ? '这项内容的临时链接将失效。' : '')
}

export function isAbsolutePath(path: string) {
  return isResourcePathText(path) && /^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/.test(path)
}

export function pathName(path: string) {
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts[parts.length - 1] || ''
}

export function readOnlyFile(path: string, name = pathName(path)): Resource {
  return { id: '', name, type: 'file', path, allowDownload: true, allowUpload: false }
}

export function validPassword(password: string) {
  return password.trim().length > 0 && new TextEncoder().encode(password).length <= 1024
}

export const validAdminPassword = validPassword

export { isLoopbackAddress as isLoopback }

export function isLoopbackHost(host: string) {
  const ip = host.trim()
  return isLoopbackAddress(ip.includes(':') ? `http://[${ip}]` : `http://${ip}`)
}

export function interfaceName(host: string) {
  if (host === '0.0.0.0') return '全部 IPv4 网卡'
  if (host === '::') return '全部 IPv6 网卡'
  return isLoopbackHost(host) ? '仅本机' : host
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

export function boundOrigin(settings: Settings, addresses: string[]) {
  if (settings.host === '0.0.0.0' || settings.host === '::') return ''
  const host = settings.host.includes(':') ? `[${settings.host}]` : settings.host
  const bound = localOrigin(`http://${host}:${settings.port}`)
  return addresses.map(localOrigin).find(addr => addr && addr === bound) || ''
}
