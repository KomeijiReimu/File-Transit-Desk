import type { AccountAccess, DirectoryInfo, ResourcePayload } from '@/types'

export function resourceTypeLabel(resource: DirectoryInfo | ResourcePayload) {
  return resource.type === 'file' ? '单文件' : '目录'
}

export function copyAccountAccess(access?: AccountAccess): AccountAccess {
  if (access == null || access.mode === 'all') return { mode: 'all' }
  return { mode: 'selected', members: [...(access.members ?? [])] }
}

export function resourceDraft(resource: DirectoryInfo): ResourcePayload {
  const file = resource.type === 'file'
  return {
    id: resource.id,
    resourceVersion: resource.resourceVersion,
    accountAccess: copyAccountAccess(resource.accountAccess),
    name: resource.name,
    type: file ? 'file' : 'directory',
    path: resource.root || '',
    allowDownload: resource.allowDownload !== false && resource.canDownload !== false,
    allowUpload: !file && Boolean(resource.allowUpload || resource.canUpload),
  }
}

export function accountScope(access?: AccountAccess) {
  if (access?.mode !== 'selected') return '所有登录用户'
  const count = access.members?.length
  return count ? `指定账号（${count}）和管理员` : '指定账号和管理员'
}

export function accessChange(current: AccountAccess | undefined, next: AccountAccess | undefined) {
  const before = copyAccountAccess(current)
  const after = copyAccountAccess(next)
  if (before.mode !== after.mode) return accountScope(after)
  if (after.mode === 'all') return ''
  const previous = new Set(before.members)
  const selected = new Set(after.members)
  const removed = [...previous].filter((member) => !selected.has(member)).length
  const added = [...selected].filter((member) => !previous.has(member)).length
  const delta = [removed && `移除 ${removed} 个账号`, added && `新增 ${added} 个账号`].filter(Boolean).join('，')
  return delta ? `${accountScope(after)}；${delta}` : ''
}

// 与服务端 sameResourceAuthorization 保持一致：仅改名不会撤销授权。
export function authorizationChanges(resource: DirectoryInfo, next: ResourcePayload) {
  const current = resourceDraft(resource)
  const changes: string[] = []
  if (current.type !== next.type) changes.push(`类型：${resourceTypeLabel(current)} → ${resourceTypeLabel(next)}`)
  if (current.path !== next.path) changes.push(`路径：${current.path} → ${next.path}`)
  if (current.allowDownload !== next.allowDownload) changes.push(next.allowDownload ? '允许下载' : '禁止下载')
  if (current.allowUpload !== next.allowUpload) changes.push(next.allowUpload ? '允许上传' : '禁止上传')
  const access = accessChange(current.accountAccess, next.accountAccess)
  if (access || (changes.length && next.accountAccess?.mode === 'selected')) {
    changes.push(`访问范围：${access || accountScope(next.accountAccess)}`)
  }
  return changes.join('；')
}
