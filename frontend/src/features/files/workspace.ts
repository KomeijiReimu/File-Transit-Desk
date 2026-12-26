import { computed, onScopeDispose, ref, watch, type Ref } from 'vue'
import { authState } from '@/auth'
import type { DirectoryInfo, FileEntry } from '@/types'
import { filterAndSort, folderHistory, type SortOrder } from './listing'

export interface FileWorkspaceOptions {
  resource: Readonly<Ref<DirectoryInfo | undefined | null>>
  path: Readonly<Ref<string>>
  entries: Readonly<Ref<FileEntry[]>>
  /** 列表响应与共享位置权限合并后的结果。 */
  canDownload: Readonly<Ref<boolean | undefined>>
  tableScroll?: Readonly<Ref<HTMLElement | null | undefined>>
  listCard?: Readonly<Ref<HTMLElement | null | undefined>>
  page?: Readonly<Ref<number>>
}

type Layout = 'list' | 'grid'
const layoutKey = 'ft-file-layout'

function readLayout(): Layout {
  try { return localStorage.getItem(layoutKey) === 'grid' ? 'grid' : 'list' }
  catch { return 'list' }
}

export function useWorkspaceListing(options: FileWorkspaceOptions) {
  const layout = ref<Layout>(readLayout())
  const search = ref('')
  const order = ref<SortOrder>('original')
  const visibleEntries = computed(() => filterAndSort(options.entries.value, search.value, order.value))
  // 手机底栏固定后，滚动的是页面内容区，而不是窗口或表格。
  const workspace = () => (options.listCard?.value ?? options.tableScroll?.value)?.closest('main')
  const subject = () => authState.user?.sessionBinding
  const folder = () => {
    const resource = options.resource.value
    return JSON.stringify([resource?.id, resource?.resourceVersion, layout.value])
  }
  let generation = 0
  onScopeDispose(() => { generation++ })

  watch(layout, (value) => {
    if (value !== 'list' && value !== 'grid') return
    try { localStorage.setItem(layoutKey, value) } catch { /* 禁用存储时仅在本页使用 */ }
  })
  watch([search, order, layout], () => {
    if (options.tableScroll?.value) options.tableScroll.value.scrollTop = 0
  })
  watch([subject, folder, options.path, search, order], () => { generation++ }, { flush: 'sync' })
  watch(subject, () => {
    search.value = ''
    order.value = 'original'
  }, { flush: 'sync' })

  // 在切换目录前、组件卸载前由页面调用。目录和筛选条件只保存在用户对象关联的内存中。
  function savePosition() {
    if (!subject() || !options.resource.value) return
    folderHistory(authState.user).save(folder(), options.path.value, {
      search: search.value, order: order.value, page: options.page?.value ?? 1,
      tableTop: options.tableScroll?.value?.scrollTop ?? 0,
      cardTop: options.listCard?.value?.scrollTop ?? 0,
      workspaceTop: workspace()?.scrollTop ?? 0,
      windowTop: window.scrollY,
    })
  }

  // 更新 resource/path 后调用，等页面重新加载至 page 且 DOM 更新后再 applyScroll()。
  function restorePosition() {
    const saved = subject() && options.resource.value
      ? folderHistory(authState.user).get(folder(), options.path.value) : undefined
    search.value = saved?.search ?? ''
    order.value = saved?.order ?? 'original'
    const id = ++generation
    return {
      page: saved?.page ?? 1,
      applyScroll() {
        if (id !== generation) return
        if (options.tableScroll?.value) options.tableScroll.value.scrollTop = saved?.tableTop ?? 0
        if (options.listCard?.value) options.listCard.value.scrollTop = saved?.cardTop ?? 0
        const main = workspace()
        if (main) main.scrollTop = saved?.workspaceTop ?? 0
        if (window.scrollY !== (saved?.windowTop ?? 0)) window.scrollTo(0, saved?.windowTop ?? 0)
      },
    }
  }
  return { layout, search, order, visibleEntries, savePosition, restorePosition }
}
