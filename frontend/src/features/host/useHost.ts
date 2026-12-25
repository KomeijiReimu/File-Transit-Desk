import { computed, onBeforeUnmount, ref, shallowRef } from 'vue'
import {
  clearSession, control, ControlError, messageFor, SessionError,
  type HostState, type Mode, type Resource, type SaveRequest, type Settings, type SystemInfo,
} from './control'
import { boundOrigin, isAbsolutePath, isLoopback, readOnlyFile, shareKind } from './sharing'

type Panel = 'settings' | 'add' | 'edit' | 'remove' | 'quit' | 'stop' | 'transfers' | 'update' | 'import'
type Action = 'profile' | 'save' | 'start' | 'stop' | 'quit' | 'link' | 'integration' | 'import'

export function useHost(launchKey: string | null) {
  const state = shallowRef<HostState>()
  const system = shallowRef<SystemInfo>()
  const pending = ref<Action>()
  const error = ref('')
  const connectionError = ref('')
  const expired = ref(false)
  const exited = ref(false)
  const panel = ref<Panel>()
  const editing = ref(-1)
  const startAfterSave = ref(false)
  const importFile = shallowRef<File>()
  const importedPath = ref('')
  const notice = ref('')
  const locked = computed(() => Boolean(state.value?.running || state.value?.stopping))
  const busy = computed(() => Boolean(pending.value || connectionError.value))

  // Each profile owns its edits. Polling updates the live service, not the working copies.
  const preview = shallowRef<Settings>()
  const drafts = ref<Partial<Record<Mode, Settings>>>({})
  const settings = computed(() => {
    const current = state.value?.settings
    if (!current || locked.value) return current
    const profile = preview.value ?? current
    return drafts.value[profile.mode] ?? profile
  })
  const dirty = computed(() => !locked.value && settings.value && (
    settings.value.mode !== state.value?.settings.mode || Boolean(drafts.value[settings.value.mode])
  ))
  const hasDrafts = computed(() => Object.keys(drafts.value).length > 0)
  const selected = ref(0)
  const item = computed(() => settings.value?.resources[selected.value])
  const link = shallowRef<{ id: string; path: string }>()
  const sharePath = computed(() => {
    if (!state.value?.running || state.value.stopping || connectionError.value || settings.value?.mode !== 'quick') return ''
    return link.value && item.value?.id === link.value.id && shareKind(item.value) ? link.value.path : ''
  })

  const lifetime = new AbortController()
  let refreshRequest: AbortController | undefined
  let timer: number | undefined

  function pause() {
    window.clearTimeout(timer)
    refreshRequest?.abort()
  }

  function schedule() {
    window.clearTimeout(timer)
    if (lifetime.signal.aborted || expired.value || exited.value || pending.value) return
    timer = window.setTimeout(refresh, state.value?.stopping ? 800 : document.hidden ? 12000 : 3000)
  }

  function fail(reason: unknown, connection = false) {
    if (reason instanceof SessionError) {
      expired.value = true
      state.value = undefined
      panel.value = undefined
      link.value = undefined
      pause()
    }
    if (expired.value || connection) connectionError.value = messageFor(reason)
    else error.value = messageFor(reason)
  }

  async function refresh() {
    pause()
    if (lifetime.signal.aborted || expired.value || exited.value) return
    const request = refreshRequest = new AbortController()
    try {
      const next = await control.state(request.signal)
      if (request.signal.aborted) return
      next.settings.resources ??= []
      next.interfaces ??= []
      next.addresses ??= []
      if (!next.running || next.stopping || next.settings.mode !== 'quick') link.value = undefined
      state.value = next
      if (!item.value) selected.value = 0
      connectionError.value = ''
    } catch (reason) {
      if (!request.signal.aborted) fail(reason, true)
    } finally {
      if (!request.signal.aborted) schedule()
    }
  }

  async function connect() {
    try {
      if (launchKey !== null) {
        const exchange = control.exchange(launchKey, lifetime.signal)
        launchKey = null
        await exchange
      }
      await refresh()
      if (!state.value || lifetime.signal.aborted) return
      system.value = await control.system(lifetime.signal)
    } catch (reason) {
      // System integration is optional; failure there must not block file sharing.
      if (!state.value || reason instanceof SessionError) fail(reason, true)
    }
  }

  async function run(action: Action, operation: () => Promise<void>) {
    if (busy.value || !state.value) return
    pause()
    pending.value = action
    error.value = ''
    try {
      await operation()
    } catch (reason) {
      fail(reason)
      if (!expired.value && (action === 'start' || action === 'stop')) await refresh()
    } finally {
      pending.value = undefined
      schedule()
    }
  }

  function open(next?: Panel, index = -1) {
    if (pending.value) return
    if (locked.value && next && !['stop', 'quit', 'transfers', 'update'].includes(next)) return
    editing.value = index
    panel.value = next
    if (next !== 'import') {
      importFile.value = undefined
      importedPath.value = ''
    }
    startAfterSave.value = false
    error.value = ''
  }

  function switchMode(mode: Mode) {
    if (mode === settings.value?.mode || locked.value) return
    return run('profile', async () => {
      notice.value = ''
      const profile = await control.profile(mode)
      profile.resources ??= []
      preview.value = profile
      selected.value = 0
      link.value = undefined
    })
  }

  function editResource(resource?: Resource) {
    const current = settings.value
    if (!current || locked.value || busy.value) return
    const resources = [...current.resources]
    const index = editing.value < 0 ? resources.length : editing.value
    if (resource) {
      resources[index] = resource
      selected.value = index
    } else {
      resources.splice(index, 1)
      if (selected.value > index || selected.value >= resources.length) selected.value = Math.max(0, selected.value - 1)
    }
    drafts.value[current.mode] = { ...current, resources }
    notice.value = ''
    open()
  }

  function setHost(host: string) {
    const profile = settings.value
    if (!profile || busy.value || locked.value) return
    drafts.value[profile.mode] = { ...profile, host }
    error.value = ''
  }

  function ignorePending() {
    if (system.value) system.value = { ...system.value, pendingFile: undefined }
  }

  async function acceptPending() {
    const path = system.value?.pendingFile
    if (!path || locked.value || busy.value) return
    if (settings.value?.mode !== 'quick') await switchMode('quick')
    if (settings.value?.mode !== 'quick' || locked.value || busy.value) return
    const index = settings.value.resources.findIndex(resource => resource.path === path && resource.type === 'file')
    if (index < 0) editResource(readOnlyFile(path))
    else selectResource(index)
    ignorePending()
  }

  function offerImport(files: FileList | null, directory = false) {
    if (panel.value || busy.value || !state.value) return
    if (locked.value || settings.value?.mode !== 'quick') {
      error.value = locked.value ? '请先停止服务，再导入文件。' : '请切换到快速共享，再导入文件。'
      return
    }
    if (!files?.length || files.length > 1 || directory) {
      error.value = '一次只能导入一个文件。要共享目录，请点「添加」。'
      return
    }
    importFile.value = files[0]
    importedPath.value = ''
    notice.value = ''
    open('import')
  }

  function importCopy() {
    const file = importFile.value
    const profile = settings.value
    if (!file || !profile || profile.mode !== 'quick' || locked.value) return
    return run('import', async () => {
      // If saving fails, retry with the already-created copy instead of copying twice.
      if (!importedPath.value) {
        const { path } = await control.importFile(file)
        if (!isAbsolutePath(path)) throw new ControlError('无法确认副本路径，请重新导入。')
        importedPath.value = path
      }
      const resources = [...profile.resources, readOnlyFile(importedPath.value, file.name)]
      await control.save({ ...profile, resources })
      delete drafts.value.quick
      preview.value = undefined
      selected.value = resources.length - 1
      notice.value = `已添加文件副本：${importedPath.value}`
      panel.value = undefined
      importFile.value = undefined
      importedPath.value = ''
      await refresh()
    })
  }

  function save(start: boolean, payload?: SaveRequest) {
    const profile = settings.value
    if (!profile || locked.value || busy.value) return
    if (!payload && profile.mode === 'server' && !state.value?.adminConfigured) {
      open('settings')
      startAfterSave.value = start
      return
    }
    return run(start ? 'start' : 'save', async () => {
      if (payload || dirty.value) {
        await control.save(payload ?? profile)
        delete drafts.value[profile.mode]
        preview.value = undefined
        panel.value = undefined
      }
      if (start) await control.command('start')
      await refresh()
      const current = state.value
      if (start && current?.running && !connectionError.value && current.settings.mode === 'quick') {
        const address = boundOrigin(current.settings, current.addresses)
        if (address && !isLoopback(address)) await issueLink()
      }
    })
  }

  async function issueLink() {
    const target = item.value
    const kind = shareKind(target)
    if (!kind || !target?.id || settings.value?.mode !== 'quick' || !state.value?.running || state.value.stopping) return
    link.value = undefined
    const { path } = await control.link(target.id, kind)
    if (!/^\/share\/[\w.~-]+$/.test(path)) throw new ControlError('临时链接无效，请重新生成。')
    link.value = { id: target.id, path }
  }

  function generateLink() {
    return run('link', issueLink)
  }

  function selectResource(index: number) {
    if (pending.value || selected.value === index) return
    selected.value = index
    link.value = undefined
    error.value = ''
  }

  function stop() {
    if (state.value?.active && panel.value !== 'stop') return open('stop')
    return run('stop', async () => {
      await control.command('stop')
      link.value = undefined
      panel.value = undefined
      await refresh()
    })
  }

  function quit() {
    return run('quit', async () => {
      await control.command('quit')
      exited.value = true
      panel.value = undefined
      link.value = undefined
      state.value = undefined
      clearSession()
    })
  }

  function toggleIntegration(key: 'autostart' | 'contextMenu') {
    const current = system.value
    if (!current?.[`${key}Supported`] || locked.value) return
    return run('integration', async () => {
      await control.integration(key, !current[key])
      system.value = { ...current, [key]: !current[key] }
    })
  }

  function resume() {
    if (!document.hidden && state.value && !pending.value) void refresh()
  }

  void connect()
  document.addEventListener('visibilitychange', resume)
  onBeforeUnmount(() => {
    lifetime.abort()
    pause()
    document.removeEventListener('visibilitychange', resume)
  })

  return {
    state, settings, system, pending, locked, busy, dirty, hasDrafts, error, connectionError, expired, exited,
    selected, item, sharePath, panel, editing, startAfterSave,
    acceptPending, ignorePending, offerImport, importCopy, importFile, importedPath, notice,
    refresh, open, switchMode, selectResource, editResource, setHost, save, generateLink, stop, quit, toggleIntegration,
  }
}
