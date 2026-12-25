import { computed, onBeforeUnmount, ref, shallowReactive, shallowRef } from 'vue'
import {
  clearSession, control, ControlError, messageFor, SessionError,
  type HostState, type Mode, type Resource, type SaveRequest, type Settings, type SystemInfo,
} from './control'
import { boundOrigin, isAbsolutePath, isLoopback, readOnlyFile, shareKind } from './sharing'

type Panel = 'settings' | 'add' | 'edit' | 'remove' | 'quit' | 'stop' | 'transfers' | 'update' | 'import'
type Action = 'profile' | 'save' | 'start' | 'stop' | 'quit' | 'link' | 'integration' | 'import'

type ShareIntent = { resource: Resource; host: string; port: number }

function sameContent(a: Resource, b: Resource) {
  return a.type === b.type && a.path === b.path && a.name === b.name
    && a.allowDownload === b.allowDownload && a.allowUpload === b.allowUpload
}

// Draft objects are immutable and have no ID yet. Persisted items require both
// a unique ID and unchanged content: an ID alone can be reused in another tab.
function resourceIndex(resources: Resource[], target: Resource) {
  if (!target.id) return resources.indexOf(target)
  const index = resources.findIndex(entry => entry.id === target.id)
  if (index < 0 || !sameContent(resources[index], target)) return -1
  return resources.some((entry, i) => i !== index && entry.id === target.id) ? -1 : index
}

function snapshot(resource: Resource) {
  return resource.id ? { ...resource } : resource
}

// Go groups directories before files and assigns IDs during save. Never guess
// by array position, or adopt an existing resource that happens to look alike.
function savedTarget(draft: Resource, submitted: Resource[], previous: Resource[], actual: Resource[]) {
  if (!submitted.includes(draft) || submitted.filter(r => !r.id && sameContent(r, draft)).length !== 1) return
  const existing = new Set([...previous, ...submitted].map(r => r.id))
  const candidates = actual.filter(r => r.id && !existing.has(r.id) && sameContent(r, draft))
  if (candidates.length === 1) return candidates[0]
}

export function useHost(launchKey: string | null) {
  const state = shallowRef<HostState>()
  const system = shallowRef<SystemInfo>()
  const pending = ref<Action>()
  const error = ref('')
  const connectionError = ref('')
  const expired = ref(false)
  const exited = ref(false)
  const panel = ref<Panel>()
  const editTarget = shallowRef<{ mode: Mode; resource: Resource }>()
  const startAfterSave = ref(false)
  const importFile = shallowRef<File>()
  const importedPath = ref('')
  const notice = ref('')
  const locked = computed(() => Boolean(state.value?.running || state.value?.stopping))
  const busy = computed(() => Boolean(pending.value || connectionError.value))
  const waitingForExit = computed(() => pending.value === 'quit' && locked.value)

  // Each profile owns its edits. Polling updates the live service, not the working copies.
  const preview = shallowRef<Settings>()
  const drafts = shallowReactive<Partial<Record<Mode, Settings>>>({})
  const settings = computed(() => {
    const current = state.value?.settings
    if (!current || locked.value) return current
    const profile = preview.value ?? current
    return drafts[profile.mode] ?? profile
  })
  const dirty = computed(() => !locked.value && settings.value && (
    settings.value.mode !== state.value?.settings.mode || Boolean(drafts[settings.value.mode])
  ))
  const hasDrafts = computed(() => Object.keys(drafts).length > 0)
  const editing = computed(() => {
    const target = editTarget.value
    return target && settings.value?.mode === target.mode ? resourceIndex(settings.value.resources, target.resource) : -1
  })
  // undefined: first visit to quick mode. null: the choice was cleared and
  // must not silently fall back to another file, even on the next poll.
  const choice = shallowRef<Resource | null>()
  const selected = computed(() => settings.value?.mode === 'quick' && choice.value
    ? resourceIndex(settings.value.resources, choice.value) : -1)
  const item = computed(() => settings.value?.resources[selected.value])
  const link = shallowRef<ShareIntent & { path: string }>()
  const sharePath = computed(() => {
    if (!link.value || connectionError.value) return ''
    return confirmedTarget(link.value, state.value) ? link.value.path : ''
  })

  function choose(resource?: Resource) {
    choice.value = resource ? snapshot(resource) : null
    link.value = undefined
  }

  function reconcile(previous: Resource[] = [], submitted?: Resource[]) {
    const profile = settings.value
    if (!profile || profile.mode !== 'quick') return
    if (choice.value === undefined) choose(profile.resources[0])
    const target = choice.value
    if (!target) return
    if (!target.id && submitted) {
      choose(savedTarget(target, submitted, previous, profile.resources))
    }
    if (selected.value < 0) {
      choose()
      notice.value = '所选内容已更改，请重新选择要分享的文件或目录。'
    }
  }

  function confirmedTarget(intent: ShareIntent, current?: HostState) {
    if (current !== state.value || !current?.running || current.stopping || current.settings.mode !== 'quick') return
    const { resources, host, port } = current.settings
    if (intent.host !== host || intent.port !== port || !intent.resource.id) return
    const index = resourceIndex(resources, intent.resource)
    if (index >= 0 && selected.value === index) return resources[index]
  }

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

  const refresh = () => readState()

  async function readState(submitted?: Resource[]) {
    pause()
    if (lifetime.signal.aborted || expired.value || exited.value) return
    const request = refreshRequest = new AbortController()
    try {
      const next = await control.state(request.signal)
      if (request.signal.aborted) return
      next.settings.resources ??= []
      next.interfaces ??= []
      next.addresses ??= []
      const previous = state.value?.settings
      state.value = next
      if (preview.value?.mode === next.settings.mode) preview.value = undefined
      reconcile(previous?.mode === 'quick' ? previous.resources : [], submitted)
      if (link.value && !confirmedTarget(link.value, next)) link.value = undefined
      if (editTarget.value && editing.value < 0) {
        open()
        error.value = '这项内容已更改，请重新选择。'
      }
      connectionError.value = ''
      return next
    } catch (reason) {
      if (!request.signal.aborted) {
        link.value = undefined
        fail(reason, true)
      }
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
      if (action === 'quit') panel.value = undefined
      fail(reason)
      if (!expired.value && (action === 'start' || action === 'stop' || action === 'link' || action === 'quit')) await refresh()
    } finally {
      pending.value = undefined
      schedule()
    }
  }

  function open(next?: Panel, index = -1) {
    if (pending.value && !(waitingForExit.value && (!next || next === 'transfers'))) return
    if (locked.value && next && !['stop', 'quit', 'transfers', 'update'].includes(next)) return
    const profile = settings.value
    const resource = profile?.resources[index]
    editTarget.value = profile && resource ? { mode: profile.mode, resource: snapshot(resource) } : undefined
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
      reconcile()
      link.value = undefined
    })
  }

  function editResource(resource?: Resource) {
    const current = settings.value
    if (!current || locked.value || busy.value) return
    const resources = [...current.resources]
    const index = editing.value
    if (index < 0 && (editTarget.value || !resource)) return
    const updateChoice = current.mode === 'quick' && (index < 0 || index === selected.value)
    if (resource) {
      if (index < 0) resources.push(resource)
      else resources[index] = resource
    } else {
      resources.splice(index, 1)
    }
    drafts[current.mode] = { ...current, resources }
    if (updateChoice) choose(resource)
    notice.value = ''
    open()
  }

  function setHost(host: string) {
    const profile = settings.value
    if (!profile || busy.value || locked.value) return
    drafts[profile.mode] = { ...profile, host }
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
      const copy = readOnlyFile(importedPath.value, file.name)
      await persist({ ...profile, resources: [...profile.resources, copy] }, copy)
      if (item.value) notice.value = `已添加文件副本：${importedPath.value}`
      importFile.value = undefined
      importedPath.value = ''
    })
  }

  async function persist(input: SaveRequest, target?: Resource) {
    await control.save(input)
    delete drafts[input.mode]
    preview.value = undefined
    panel.value = undefined
    if (input.mode === 'quick') choose(target)
    return readState(input.mode === 'quick' ? input.resources : undefined)
  }

  function save(start: boolean, payload?: SaveRequest) {
    const profile = settings.value
    if (!profile || locked.value || busy.value) return
    if (!payload && profile.mode === 'server' && !state.value?.adminConfigured) {
      open('settings')
      startAfterSave.value = start
      return
    }
    const input = payload ?? profile
    const requested = item.value
    return run(start ? 'start' : 'save', async () => {
      if (payload || dirty.value) {
        const saved = await persist(input, requested)
        if (!saved || saved.settings.mode !== input.mode || saved.running || saved.stopping) return
      }
      if (!start) return
      // Freeze the selected resource before starting. A later refresh may
      // reorder it, but must never substitute another item for auto-sharing.
      const target = item.value
      const intent = input.mode === 'quick' && requested && target && sameContent(requested, target)
        && (!requested.id || requested.id === target.id)
        ? { resource: snapshot(target), host: input.host, port: input.port } : undefined
      if (input.mode === 'quick' && !intent) {
        error.value = '请重新选择要分享的文件或目录。'
        return
      }
      await control.command('start')
      const current = await refresh()
      if (!current || !intent) return
      const address = boundOrigin(current.settings, current.addresses)
      if (address && !isLoopback(address)) await issueLink(intent, current)
    })
  }

  async function issueLink(intent: ShareIntent, current?: HostState) {
    link.value = undefined
    const target = confirmedTarget(intent, current ?? await refresh())
    const kind = shareKind(target)
    if (!target || !kind) return
    const { path } = await control.link(target, kind)
    if (!/^\/share\/[\w.~-]+$/.test(path)) throw new ControlError('临时链接无效，请重新生成。')
    const verified = await refresh()
    if (confirmedTarget(intent, verified)) link.value = { ...intent, path }
  }

  function generateLink() {
    const profile = settings.value
    if (!profile || !item.value) return
    const intent = { resource: snapshot(item.value), host: profile.host, port: profile.port }
    return run('link', () => issueLink(intent))
  }

  function selectResource(index: number) {
    if (pending.value || settings.value?.mode !== 'quick' || selected.value === index) return
    choose(settings.value.resources[index])
    notice.value = ''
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
      // The active count is only a snapshot. Keep transfer controls available
      // until the server acknowledges that it has finished draining.
      link.value = undefined
      panel.value = locked.value ? 'transfers' : undefined
      await control.command('quit')
      exited.value = true
      panel.value = undefined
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
    selected, item, sharePath, panel, editing, startAfterSave, waitingForExit,
    acceptPending, ignorePending, offerImport, importCopy, importFile, importedPath, notice,
    refresh, open, switchMode, selectResource, editResource, setHost, save, generateLink, stop, quit, toggleIntegration,
  }
}
