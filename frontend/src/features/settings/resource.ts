import type { DirectoryInfo, ResourcePayload } from '@/types'

export function resourceTypeLabel(resource: DirectoryInfo | ResourcePayload) {
  return resource.type === 'file' ? '单文件' : '目录'
}

export function resourceDraft(resource: DirectoryInfo): ResourcePayload {
  const file = resource.type === 'file'
  return {
    id: resource.id,
    name: resource.name,
    type: file ? 'file' : 'directory',
    path: resource.root || '',
    allowDownload: file || (resource.allowDownload !== false && resource.canDownload !== false),
    allowUpload: !file && Boolean(resource.allowUpload || resource.canUpload),
  }
}

// 与服务端 sameResourceAuthorization 保持一致：仅改名不会撤销授权。
export function authorizationChanges(resource: DirectoryInfo, next: ResourcePayload) {
  const current = resourceDraft(resource)
  const changes: string[] = []
  if (current.type !== next.type) changes.push(`类型：${resourceTypeLabel(current)} → ${resourceTypeLabel(next)}`)
  if (current.path !== next.path) changes.push(`路径：${current.path} → ${next.path}`)
  if (current.allowDownload !== next.allowDownload) changes.push(next.allowDownload ? '允许下载' : '禁止下载')
  if (current.allowUpload !== next.allowUpload) changes.push(next.allowUpload ? '允许上传' : '禁止上传')
  return changes.join('；')
}
