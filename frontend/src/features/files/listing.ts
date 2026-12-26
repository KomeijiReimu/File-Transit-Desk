import type { FileEntry, UserInfo } from '@/types'

export const sortLabels = {
  original: '默认顺序',
  nameAsc: '名称：升序',
  nameDesc: '名称：降序',
  sizeAsc: '大小：从小到大',
  sizeDesc: '大小：从大到小',
  timeDesc: '修改时间：从新到旧',
  timeAsc: '修改时间：从旧到新',
}
export type SortOrder = keyof typeof sortLabels

const byName = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })

function numericValue(entry: FileEntry, order: SortOrder) {
  if (entry.metadataKnown === false) return NaN
  if (order.startsWith('time')) return Date.parse(entry.modifiedAt || entry.mtime || '')
  if (entry.isDir || entry.type === 'dir' || entry.type === 'directory') return NaN
  return entry.size ?? NaN
}

export function filterAndSort(entries: FileEntry[], search: string, order: SortOrder) {
  const term = search.trim().toLowerCase()
  const matches = entries.filter((entry) => !term || entry.name.toLowerCase().includes(term))
  if (order === 'original') return matches
  const direction = order.endsWith('Asc') ? 1 : -1
  return matches.sort((a, b) => {
    if (order.startsWith('name')) return direction * byName.compare(a.name, b.name)
    const left = numericValue(a, order)
    const right = numericValue(b, order)
    // 无大小的文件夹和缺少元数据的项目始终排在已知值之后。
    if (Number.isNaN(left) || Number.isNaN(right)) return Number(Number.isNaN(left)) - Number(Number.isNaN(right))
    return direction * (left - right)
  })
}

interface FolderPosition {
  search: string
  order: SortOrder
  page: number
  tableTop: number
  cardTop: number
  workspaceTop: number
  windowTop: number
}

// 只记住浏览位置，不缓存列表和权限。登录主体更换后不复用旧视图。
const histories = new WeakMap<UserInfo, Map<string, FolderPosition>>()

export function folderHistory(user: UserInfo | null) {
  const positions = (user && histories.get(user)) || new Map<string, FolderPosition>()
  if (user) histories.set(user, positions)
  return {
    get: (dir: string, path: string) => positions.get(JSON.stringify([dir, path])),
    save(dir: string, path: string, position: FolderPosition) {
      const key = JSON.stringify([dir, path])
      positions.delete(key)
      positions.set(key, position)
      if (positions.size > 50) positions.delete(positions.keys().next().value!)
    },
  }
}
