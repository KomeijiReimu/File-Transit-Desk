import { computed, onBeforeUnmount, ref, shallowReactive, shallowRef } from 'vue'
import { accessChange, copyAccountAccess } from '@/features/settings/resource'
import type { AccountAccess } from '@/types'
import {
  clearSession, control, ControlError, messageFor, SessionError,
  type Access, type HostState, type LinkOptions, type Mode, type Resource, type SaveRequest,
  type SaveResult, type Settings, type StorageInfo, type SystemInfo,
} from './control'
import { isAbsolutePath, readOnlyFile, shareKind, validPassword } from './sharing'
import { handOffFolder, type FolderDrop } from './folderDrop'

export type Panel = 'settings' | 'add' | 'add-folder' | 'edit' | 'toggle' | 'remove' | 'quit' | 'stop' | 'transfers' | 'update' | 'import'
  | 'storage' | 'inbox' | 'accounts' | 'activity' | 'messages' | 'links' | 'link' | 'audience' | 'original'
type Action = 'profile' | 'save' | 'start' | 'stop' | 'stop-now' | 'quit' | 'link' | 'integration' | 'import' | 'storage'

type ShareIntent = { resource: Resource; host: string; port: number; managementId: string; access: Access }
type DropItem = { webkitGetAsEntry?: () => { isDirectory: boolean } | null; getAsFile?: () => File | null }
type Saved = { state: HostState; added: SaveResult['added'] }

const drainDelays = [60, 120, 250, 500]
const staleForm = '设置已更改，请关闭后重新打开再保存。'
const unconfirmedLink = '未能确认临时链接是否已创建。请先到主界面底部的「链接」中查看，以免重复创建。'
const retryStop = '无法确认停止请求是否生效，请重试。'
const retryQuit = '无法确认退出请求是否生效，请重试。'

function isWaiting(current?: HostState) {
  return current?.stopping && current.active > 0 && current.waitingForTransfers === true
}

function sameContent(a: Resource, b: Resource) {
  return a.type === b.type && a.path === b.path && a.name === b.name
    && a.allowDownload === b.allowDownload && a.allowUpload === b.allowUpload
    && !!a.disabled === !!b.disabled && !accessChange(a.accountAccess, b.accountAccess)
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
  if (!resource.id) return resource
  return resource.accountAccess ? { ...resource, accountAccess: copyAccountAccess(resource.accountAccess) } : { ...resource }
}

// Go groups directories before files and assigns IDs during save. Never guess
// by array position, or adopt an existing resource that happens to look alike.
function savedTarget(draft: Resource, submitted: Resource[], previous: Resource[], actual: Resource[], added: SaveResult['added']) {
  if (!submitted.includes(draft) || submitted.filter(r => !r.id && sameContent(r, draft)).length !== 1) return
  const existing = new Set([...previous, ...submitted].map(r => r.id))
  // An explicit receipt is authoritative: never fall back to another ID, even
  // when the original path happens to match the read-back path exactly.
  let expected = draft
  if (added !== undefined) {
    const drafts = submitted.filter(r => !r.id)
    if (!Array.isArray(added) || added.length !== drafts.length) return
    const receipt = added.find(entry => entry?.inputPath === draft.path)
    if (!receipt?.id || typeof receipt.id !== 'string' || !isAbsolutePath(receipt.path)) return
    if (drafts.filter(r => r.path === draft.path).length !== 1 || added.some(entry => !entry)) return
    if (added.filter(r => r.inputPath === draft.path || r.id === receipt.id || r.path === receipt.path).length !== 1) return
    expected = { ...draft, id: receipt.id, path: receipt.path }
  }
  const candidates = actual.filter(r => r.id && !existing.has(r.id) && sameContent(r, expected))
  if (candidates.length !== 1 || (expected.id && candidates[0].id !== expected.id)) return
  if (resourceIndex(actual, candidates[0]) >= 0) return candidates[0]
}

export function useHost(launchKey: string | null) {
  const state = shallowRef<HostState>()
  const storage = shallowRef<StorageInfo>()
  const system = shallowRef<SystemInfo>()
  const pending = ref<Action>()
  const error = ref('')
  const connectionError = ref('')
  // The connection banner takes precedence over action errors during an outage.
  const connectionAlert = computed(() => connectionError.value && error.value === unconfirmedLink
    ? `连接中断。${unconfirmedLink}` : connectionError.value)
  const expired = ref(false)
  const exited = ref(false)
  const panel = ref<Panel>()
  const editTarget = shallowRef<{ mode: Mode; resource: Resource }>()
  const pendingOriginal = shallowRef<Resource>()
  const folderDrop = shallowRef<FolderDrop>()
  const importFiles = shallowRef<File[]>([])
  const importedPaths = ref<string[]>([])
  const importFile = computed(() => importFiles.value[0])
  const importedPath = computed(() => importedPaths.value[0] ?? '')
  const notice = ref('')
  const lastAddition = shallowRef<{ revision: string; ids: Set<string>; message: string; imported: boolean }>()
  const undoable = computed(() => {
    const added = lastAddition.value
    return added && added.message === notice.value && state.value?.settings.revision === added.revision ? added : undefined
  })
  const locked = computed(() => Boolean(state.value?.stopping || state.value?.exiting))
  const busy = computed(() => Boolean(pending.value || connectionError.value || state.value?.exiting))
  const quitInFlight = ref(false)
  const exitInterrupt = shallowRef<symbol>()
  // A snapshot can confirm an exit in progress, never completion of /quit.
  const waitingForExit = computed(() => Boolean(state.value?.exiting
    || (pending.value === 'quit' && (state.value?.running || locked.value))))
  const stopIntent = ref<'wait' | 'interrupt' | 'unknown'>()
  let lostCommand: 'stop-now' | 'quit' | undefined
  const interruptDisabled = computed(() => Boolean(connectionError.value || (pending.value && !quitInFlight.value)
    || (state.value?.exiting && !state.value.stopping) || exitInterrupt.value || stopIntent.value === 'interrupt'))
  const stopStatus = computed(() => {
    if (connectionError.value || stopIntent.value === 'unknown') return '暂时无法确认停止进度'
    if (state.value?.exiting && !state.value.stopping) return '正在退出'
    const interrupting = pending.value === 'stop-now' || exitInterrupt.value || stopIntent.value === 'interrupt'
    const waiting = stopIntent.value === 'wait' || isWaiting(state.value)
    return !interrupting && waiting ? '正在等待传输完成' : '正在停止共享'
  })

  // Each profile owns its edits. Polling updates the live service, not the working copies.
  const preview = shallowRef<Settings>()
  const resourceBase = shallowRef<Settings>()
  let audienceGeneration: string | undefined
  let settingsOrigin: Settings | undefined
  const drafts = shallowReactive<Partial<Record<Mode, Settings>>>({})
  const settings = computed(() => {
    const profile = preview.value ?? resourceBase.value ?? state.value?.settings
    return profile && (drafts[profile.mode] ?? profile)
  })

  function staleSnapshot() {
    const live = state.value?.settings
    const source = settings.value
    if (!source || !live) return false
    if (audienceGeneration !== undefined && audienceGeneration !== state.value?.managementId) return true
    if (pendingOriginal.value && (system.value?.pendingFile !== pendingOriginal.value.path || pendingResource.value)) return true
    // Only an explicit profile switch may target an inactive profile. The
    // backend compares that profile's revision atomically on save.
    if (settingsOrigin && (settingsOrigin.mode !== live.mode || settingsOrigin.revision !== live.revision)) return true
    if (source.mode !== live.mode) return !preview.value
    if (resourceBase.value && source.access !== live.access) return true
    return source.revision !== live.revision
  }

  function checkSnapshot() {
    if (!staleSnapshot()) return true
    error.value = staleForm
    return false
  }

  const dirty = computed(() => Boolean(settings.value && (
    settings.value.access !== state.value?.settings.access || drafts[settings.value.mode]
  )))
  const hasDrafts = computed(() => dirty.value || Object.keys(drafts).length > 0)
  const editing = computed(() => {
    const target = editTarget.value
    return target && settings.value?.mode === target.mode ? resourceIndex(settings.value.resources, target.resource) : -1
  })
  // undefined: first visit. null: the choice was cleared and
  // must not silently fall back to another file, even on the next poll.
  const choice = shallowRef<Resource | null>()
  const selected = computed(() => settings.value && choice.value
    ? resourceIndex(settings.value.resources, choice.value) : -1)
  const item = computed(() => settings.value?.resources[selected.value])
  const pendingResource = computed(() => {
    const path = system.value?.pendingFile
    return path ? state.value?.settings.resources.find(entry => entry.type === 'file' && entry.path === path) : undefined
  })
  const link = shallowRef<ShareIntent & { path: string }>()
  const sharePath = computed(() => {
    if (!link.value || connectionError.value) return ''
    return confirmedTarget(link.value, state.value) ? link.value.path : ''
  })

  function choose(resource?: Resource) {
    choice.value = resource ? snapshot(resource) : null
    link.value = undefined
  }

  function reconcile(previous: Resource[] = [], submitted?: Resource[], added?: SaveResult['added']) {
    const profile = settings.value
    if (!profile) return
    if (choice.value === undefined) choose(profile.resources[0])
    const target = choice.value
    if (!target) return
    if (!target.id && submitted) {
      choose(savedTarget(target, submitted, previous, profile.resources, added))
    }
    if (selected.value < 0) {
      choose()
      notice.value = '所选内容已更改，请重新选择要分享的文件或目录。'
    }
  }

  function confirmedTarget(intent: ShareIntent, current?: HostState) {
    if (current !== state.value || !current?.running || locked.value || dirty.value) return
    if (!intent.managementId || intent.managementId !== current.managementId || intent.access !== current.settings.access) return
    const { resources, host, port } = current.settings
    if (intent.host !== host || intent.port !== port || !intent.resource.id || intent.resource.disabled) return
    const index = resourceIndex(resources, intent.resource)
    if (index >= 0 && selected.value === index) return resources[index]
  }

  const lifetime = new AbortController()
  let refreshRequest: AbortController | undefined
  let readingSystem = false
  let timer: number | undefined
  let drainStep = 0

  function pause() {
    window.clearTimeout(timer)
    refreshRequest?.abort()
  }

  function schedule() {
    window.clearTimeout(timer)
    if (lifetime.signal.aborted || expired.value || exited.value || pending.value || !storage.value?.root) return
    if (!state.value?.stopping) drainStep = 0
    const delay = state.value?.stopping ? drainDelays[drainStep++] ?? 800 : document.hidden ? 12000 : 3000
    timer = window.setTimeout(refresh, delay)
  }

  function fail(reason: unknown, connection = false) {
    if (lifetime.signal.aborted || exited.value) return
    if (reason instanceof SessionError) {
      expired.value = true
      state.value = undefined
      system.value = undefined
      storage.value = undefined
      reset()
      lifetime.abort()
      pause()
    }
    if (expired.value || connection) connectionError.value = messageFor(reason)
    else error.value = messageFor(reason)
  }

  // Reading system consumes the next shell request. Don't fetch a second one
  // while a file awaits a decision, and never abort it when pausing state polls.
  async function readSystem() {
    if (readingSystem || system.value?.pendingFile || !state.value || state.value.exiting || lifetime.signal.aborted) return
    readingSystem = true
    try {
      const next = await control.system(lifetime.signal)
      if (!lifetime.signal.aborted && !exited.value) system.value = next
    } catch (reason) {
      if (reason instanceof SessionError) fail(reason, true)
    } finally {
      readingSystem = false
    }
  }

  async function refresh() {
    if (pending.value || lifetime.signal.aborted || exited.value) return
    if (!storage.value?.root) return loadStorage()
    const next = await readState()
    if (next && !next.stopping) void readSystem()
    return next
  }

  async function readState(submitted?: Settings, added?: SaveResult['added']) {
    pause()
    if (lifetime.signal.aborted || expired.value || exited.value) return
    const request = refreshRequest = new AbortController()
    try {
      const next = await control.state(request.signal)
      if (request.signal.aborted) return
      next.managementId ??= ''
      next.settings.resources ??= []
      next.interfaces ??= []
      next.addresses ??= []
      const last = state.value
      const previous = last?.settings
      const replaced = last?.running && last.managementId !== next.managementId
      // A concurrent stop-now can outlive the quit response it accompanied.
      if (!next.exiting) exitInterrupt.value = undefined
      if ((panel.value === 'stop' && (!next.running || replaced)) || (panel.value === 'quit' && next.exiting)) closePanel()
      // Draining snapshots have no management ID. The new state only tells
      // us whether a retry is useful now, not what the lost request did.
      const canRetryStop = isWaiting(next) || panel.value === 'stop'
      if ((error.value === retryStop && !canRetryStop) || (error.value === retryQuit && next.exiting)) error.value = ''
      if (!error.value && !next.error) {
        if (lostCommand === 'stop-now' && canRetryStop) error.value = retryStop
        if (lostCommand === 'quit' && !next.exiting) error.value = retryQuit
      }
      lostCommand = undefined
      // Only an acknowledged interruption outranks a late waiting snapshot.
      if (!next.stopping || stopIntent.value !== 'interrupt' || (next.managementId && next.managementId !== last?.managementId)) {
        stopIntent.value = undefined
      }
      state.value = next
      if (lastAddition.value && !undoable.value) {
        if (notice.value === lastAddition.value.message) notice.value = ''
        lastAddition.value = undefined
      }
      const changedDomain = previous && previous.access !== next.settings.access
      // Older desktops have no revision. Keep following reorderings by full
      // identity, but never adopt a new revision into an already open form.
      const base = resourceBase.value
      if (base && base.access === next.settings.access && base.revision === undefined && next.settings.revision === undefined) {
        resourceBase.value = next.settings
      }
      if (!submitted && (changedDomain || replaced)) {
        choose()
        if (panel.value === 'link') {
          closePanel()
          error.value = '服务已更改，请重新选择。'
        }
      }
      if (submitted && submitted.access !== next.settings.access) choose()
      reconcile(previous?.mode === next.settings.mode ? previous.resources : [], submitted?.resources, added)
      if (link.value && !confirmedTarget(link.value, next)) link.value = undefined
      if (staleSnapshot()) {
        if (!error.value.includes(staleForm)) error.value = error.value ? `${error.value} ${staleForm}` : staleForm
      } else if (editTarget.value && editing.value < 0) {
        closePanel()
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

  async function loadStorage() {
    try {
      const info = await control.storage(lifetime.signal)
      if (lifetime.signal.aborted || exited.value) return
      storage.value = info
      connectionError.value = ''
      if (!info.root) return
      const next = await readState()
      if (next) void readSystem()
      return next
    } catch (reason) {
      fail(reason, true)
    }
  }

  async function connect() {
    try {
      if (launchKey !== null) {
        const exchange = control.exchange(launchKey, lifetime.signal)
        launchKey = null
        await exchange
      }
      await loadStorage()
    } catch (reason) {
      fail(reason, true)
    }
  }

  async function run<T>(action: Action, operation: () => Promise<T>) {
    if (lifetime.signal.aborted || exited.value) return
    if (action === 'stop-now' ? interruptDisabled.value : busy.value) return
    if (!state.value && !(storage.value && (action === 'storage' || action === 'quit'))) return
    pause()
    pending.value = action
    error.value = ''
    try {
      return await operation()
    } catch (reason) {
      if ((action === 'stop-now' || action === 'stop' || action === 'quit') && stopIntent.value !== 'interrupt') {
        stopIntent.value = 'unknown'
      }
      lostCommand = state.value && (action === 'stop-now' || action === 'quit') && !(reason instanceof ControlError) ? action : undefined
      // A successful state read clears the outage, not an unrelated action error.
      fail(reason, !!lostCommand)
      if (state.value && ['start', 'stop', 'stop-now', 'link', 'quit', 'save', 'import'].includes(action)) await readState()
      if (action === 'quit' && !state.value?.exiting) closePanel()
    } finally {
      pending.value = undefined
      schedule()
    }
  }

  function setStorage(path: string, migrate = false) {
    if (!storage.value || storage.value.fixed || busy.value) return
    if (!isAbsolutePath(path)) {
      error.value = '请选择数据文件夹或输入完整路径。'
      return
    }
    return run('storage', async () => {
      const result = await control.setStorage(path, migrate)
      if (!result.ok) throw new ControlError('未能更改数据位置，请重试。')
      reset()
      state.value = undefined
      storage.value = undefined
      await loadStorage()
    })
  }

  function closePanel() {
    panel.value = undefined
    editTarget.value = undefined
    pendingOriginal.value = undefined
    folderDrop.value = undefined
    resourceBase.value = undefined
    audienceGeneration = undefined
    settingsOrigin = undefined
    importFiles.value = []
    importedPaths.value = []
  }

  function reset() {
    closePanel()
    exitInterrupt.value = undefined
    stopIntent.value = undefined
    lostCommand = undefined
    preview.value = undefined
    delete drafts.quick
    delete drafts.server
    choice.value = undefined
    lastAddition.value = undefined
    link.value = undefined
    notice.value = ''
    error.value = ''
  }

  function discard() {
    if (pending.value) return
    preview.value = undefined
    delete drafts.quick
    delete drafts.server
    closePanel()
    error.value = ''
    reconcile()
  }

  function open(next?: Panel, index = -1) {
    if ((pending.value || state.value?.exiting) && !(waitingForExit.value && (!next || next === 'transfers'))) return
    if (locked.value && next && !['stop', 'quit', 'transfers', 'update'].includes(next)) return
    const targetsResource = next === 'edit' || next === 'toggle' || next === 'remove' || next === 'audience'
    const changesResources = targetsResource || next === 'add' || next === 'add-folder' || next === 'import' || next === 'original'
    if (panel.value === 'settings' && changesResources) {
      error.value = '请先保存或取消设置更改。'
      return
    }
    if (panel.value === 'settings' && next !== 'settings') discard()
    closePanel()
    const profile = settings.value
    const resource = profile?.resources[index]
    if (targetsResource) {
      if (!profile || !resource || resourceIndex(profile.resources, resource) < 0) return
      if (next === 'audience' && (profile.access !== 'accounts' || !resource.disabled)) return
      editTarget.value = { mode: profile.mode, resource: snapshot(resource) }
    }
    if (next === 'original') {
      const path = system.value?.pendingFile
      if (!path || pendingResource.value || profile?.access !== 'accounts') return
      pendingOriginal.value = readOnlyFile(path)
    }
    if ((next === 'import' || next === 'audience' || next === 'original') && profile?.access === 'accounts') {
      audienceGeneration = state.value?.managementId
    }
    if (next === 'settings') {
      settingsOrigin = state.value?.settings
      preview.value = profile
    }
    if (changesResources) resourceBase.value = profile
    panel.value = next
    if (!waitingForExit.value) error.value = ''
  }

  function switchAccess(access: Access) {
    const current = settings.value
    if (!current || access === current.access || !checkSnapshot() || locked.value || busy.value) return
    const mode = access === 'accounts' ? 'server' : 'quick'
    return run('profile', async () => {
      const profile = current.mode === mode ? current : await control.profile(mode, lifetime.signal)
      if (lifetime.signal.aborted) return
      if (profile.mode !== mode) throw new ControlError('无法读取访问设置，请重试。')
      settingsOrigin ??= state.value?.settings
      preview.value = { ...profile, access, resources: profile.resources ?? [] }
      if (drafts[mode]) drafts[mode] = { ...drafts[mode], access }
      if (current.mode !== mode) choose()
      else link.value = undefined
      notice.value = ''
    })
  }

  function resourceChange(resource?: Resource) {
    const current = settings.value
    if (!current || !checkSnapshot() || locked.value || busy.value) return
    const resources = [...current.resources]
    const index = editing.value
    if (index < 0 && (editTarget.value || !resource)) return
    if (resource && (!isAbsolutePath(resource.path) || resource.id !== (resources[index]?.id ?? ''))) {
      error.value = '请重新选择文件或文件夹。'
      return
    }
    if (resource) {
      if (resources[index]?.disabled && resource.disabled === undefined) resource = { ...resource, disabled: true }
      if (index < 0) resources.push(resource)
      else resources[index] = resource
    } else {
      resources.splice(index, 1)
    }
    return { profile: { ...current, resources }, target: index < 0 || index === selected.value ? resource : item.value }
  }

  function editResource(resource?: Resource) {
    const change = resourceChange(resource)
    if (!change) return
    drafts[change.profile.mode] = change.profile
    choose(change.target)
    notice.value = ''
    open()
  }

  function canSaveResource() {
    if (busy.value || !state.value || !checkSnapshot() || locked.value) return false
    if (hasDrafts.value || preview.value) {
      error.value = '请先保存或取消设置更改。'
      return false
    }
    return true
  }

  async function saveResource(resource?: Resource, dropId?: string) {
    if (!canSaveResource()) return
    if (dropId && (panel.value !== 'add-folder' || dropId !== folderDrop.value?.id || resource?.type !== 'directory' || resource.id)) return
    const change = resourceChange(resource)
    if (!change) return
    const before = state.value!.settings
    return run('save', async () => {
      const saved = await persist(dropId ? { ...change.profile, dropId } : change.profile, change.target)
      if (saved && resource && !resource.id) return rememberAddition(before, change.profile, saved, `已添加「${resource.name}」。`)
    })
  }

  function saveAudience(access: AccountAccess) {
    if (access.mode === 'selected' && !access.members?.length) return
    if (panel.value === 'original' && pendingOriginal.value) {
      return addPendingFile({ ...pendingOriginal.value, accountAccess: copyAccountAccess(access) })
    }
    const target = editTarget.value?.resource
    if (panel.value !== 'audience' || !target?.disabled || !accessChange(target.accountAccess, access)) return
    return saveResource({ ...target, accountAccess: copyAccountAccess(access) })
  }

  // Return only confirmed additions, in submission order, even if the server
  // reordered them. Undo additionally requires the version we read back.
  function rememberAddition(before: Settings, submitted: Settings, saved: Saved, message: string) {
    const { revision, resources, access } = saved.state.settings
    if (access !== before.access || resources.length !== submitted.resources.length) return
    const added = submitted.resources.filter(entry => !entry.id)
    const confirmed = added.map(entry => savedTarget(entry, submitted.resources, before.resources, resources, saved.added))
      .filter((entry): entry is Resource => !!entry)
    const ids = new Set(confirmed.map(entry => entry.id))
    if (!added.length || ids.size !== added.length || confirmed[0] !== item.value) return
    if (before.resources.some(entry => resourceIndex(resources, entry) < 0)) return
    notice.value = message
    if (revision) lastAddition.value = { revision, ids, message, imported: pending.value === 'import' }
    return confirmed
  }

  function undoAddition() {
    const added = undoable.value
    const profile = state.value?.settings
    if (!added || !profile || !canSaveResource() || panel.value) return
    const resources = profile.resources.filter(entry => !added.ids.has(entry.id))
    if (resources.length + added.ids.size !== profile.resources.length) return
    return run('save', async () => {
      const saved = await persist({ ...profile, resources }, resources[0])
      if (saved && !saved.state.settings.resources.some(entry => added.ids.has(entry.id))) {
        notice.value = '已撤销添加，本机文件已保留。'
      }
    })
  }

  function setHost(host: string) {
    const profile = settings.value
    if (!profile || busy.value || locked.value) return
    drafts[profile.mode] = { ...profile, host }
    error.value = ''
  }

  function ignorePending() {
    if (pending.value || panel.value || state.value?.exiting) return
    if (system.value) system.value = { ...system.value, pendingFile: undefined }
    void readSystem()
  }

  async function addPendingFile(file: Resource) {
    const added = await saveResource(file)
    if (added && system.value?.pendingFile === file.path) ignorePending()
    return added
  }

  async function acceptPending() {
    const path = system.value?.pendingFile
    if (!path || panel.value || !settings.value || !canSaveResource()) return
    const existing = pendingResource.value
    if (existing) {
      const index = resourceIndex(settings.value.resources, existing)
      if (index < 0) return
      // Viewing an existing entry is not a save or a retry of a previous error.
      if (index !== selected.value) choose(existing)
      ignorePending()
      return [existing]
    }
    if (settings.value.access === 'accounts') {
      open('original')
      return
    }
    return addPendingFile(readOnlyFile(path))
  }

  function offerImport(files: FileList | File[] | null, items: DropItem[] = [], trustedDrop = false) {
    if (panel.value || !canSaveResource()) return
    const selection = Array.from(files ?? [])
    // A directory may have no File or a single placeholder. Only its kind is
    // useful here: neither its name nor its virtual entry path is a local path.
    const entries = items.map(item => {
      try { return item.webkitGetAsEntry?.() } catch { return null }
    })
    notice.value = ''
    if (entries.length === 1 && entries[0]?.isDirectory && selection.length <= 1) {
      open('add-folder')
      // A drop can precede /system. Only the embedded WebView2 exposes this
      // bridge, and its File must be read synchronously during the event.
      folderDrop.value = handOffFolder(trustedDrop, items[0])
      return
    }
    if (entries.some(entry => entry?.isDirectory) || selection.some(file => file.webkitRelativePath)) {
      error.value = '请单独拖入一个文件夹。要导入多个文件，请只选择文件。'
      return
    }
    if (!selection.length || (items.length && items.length !== selection.length) || entries.includes(null)) {
      error.value = '无法读取全部内容。请重新选择文件，或点「添加共享内容」选择文件夹。'
      return
    }
    open('import')
    importFiles.value = selection
  }

  function importCopy(access?: AccountAccess) {
    const files = importFiles.value
    const profile = settings.value
    if (panel.value !== 'import' || !files.length || !profile || !canSaveResource()) return
    // Freeze the audience before copying. An account import must have an
    // explicit choice, never a fallback to everyone after an async request.
    if (profile.access === 'accounts' && (!access || (access.mode === 'selected' && !access.members?.length))) return
    const scope = profile.access === 'accounts' ? copyAccountAccess(access) : undefined
    return run('import', async () => {
      // Resume at the first missing copy after an upload or save failure.
      for (const file of files.slice(importedPaths.value.length)) {
        const { path } = await control.importFile(file, lifetime.signal)
        if (lifetime.signal.aborted) return
        if (!isAbsolutePath(path)) throw new ControlError('无法确认副本路径，请重新导入。')
        importedPaths.value.push(path)
      }
      const copies = files.map((file, i) => {
        const copy = readOnlyFile(importedPaths.value[i], file.name)
        if (scope) copy.accountAccess = copyAccountAccess(scope)
        return copy
      })
      const submitted = { ...profile, resources: [...profile.resources, ...copies] }
      const saved = await persist(submitted, copies[0])
      if (saved) return rememberAddition(profile, submitted, saved, `已添加 ${copies.length} 个文件副本。`)
    })
  }

  async function persist(input: SaveRequest, target?: Resource): Promise<Saved | undefined> {
    const { ok, added } = await control.save(input, lifetime.signal)
    if (!ok) throw new ControlError('未能保存设置，请重试。')
    if (lifetime.signal.aborted) return
    delete drafts[input.mode]
    preview.value = undefined
    closePanel()
    notice.value = ''
    choose(target)
    const current = await readState(input, added)
    if (current) return { state: current, added }
  }

  function save(andStart: boolean, payload?: SaveRequest) {
    const profile = settings.value
    if (!profile || !checkSnapshot() || locked.value || busy.value) return
    if (payload && (payload.access !== profile.access || payload.mode !== profile.mode)) {
      error.value = '访问方式已更改，请重新选择。'
      return
    }
    if (andStart && !payload && !dirty.value) return start()
    // The settings form does not own the resource list. Preserve live edits in
    // this profile, but never substitute resources from another access domain.
    const current = state.value?.settings
    const resources = profile.revision === undefined && current?.mode === profile.mode && !drafts[profile.mode]
      ? current.resources : profile.resources
    const input: SaveRequest = { ...profile, ...payload }
    const { password, guestPassword, accessPassword, disableGuest, totpSecret, totpCode, ...base } = input
    const request: SaveRequest = { ...base, resources, revision: profile.revision }
    if (request.access === 'accounts') {
      if (request.totpEnabled && (totpSecret || totpCode)) {
        request.totpSecret = totpSecret
        request.totpCode = totpCode
      }
      if (password) request.password = password
      if (disableGuest) request.disableGuest = true
      else if (guestPassword) request.guestPassword = guestPassword
    } else if (request.access === 'password' && accessPassword) request.accessPassword = accessPassword
    if ([request.password, request.guestPassword, request.accessPassword].some(value => value && !validPassword(value))) {
      error.value = '密码不能超过 1024 字节。'
      return
    }
    return run('save', async () => {
      const saved = (await persist(request, item.value))?.state
      if (!andStart || !saved || saved.running || locked.value || saved.settings.access !== request.access) return
      await startService()
    })
  }

  async function startService() {
    await control.command('start', lifetime.signal)
    await readState()
  }

  function start() {
    if (locked.value || state.value?.running) return
    return run('start', startService)
  }

  async function issueLink(intent: ShareIntent, options?: LinkOptions) {
    link.value = undefined
    const target = confirmedTarget(intent, await readState())
    const kind = shareKind(target)
    if (!target || !kind) {
      if (!connectionError.value) error.value = '请重新选择可分享的文件或文件夹。'
      return
    }
    // Only an explicit rejection is definitive after sending the request.
    // The service may already have created a link before losing its response.
    let path: unknown
    try {
      const result = await control.link(target, kind, intent.managementId, options, lifetime.signal)
      path = result?.path
    } catch (reason) {
      if (reason instanceof ControlError) {
        const { status } = reason
        if (status === undefined || (status < 500 && status !== 408 && status !== 499)) throw reason
      }
    }
    const verified = await readState()
    if (lifetime.signal.aborted) return
    if (typeof path === 'string' && /^\/share\/(?!\.{1,2}$)[\w.~-]+$/.test(path) && confirmedTarget(intent, verified)) {
      link.value = { ...intent, path }
      return
    }
    if (panel.value === 'link') closePanel()
    notice.value = ''
    error.value = unconfirmedLink
  }

  function generateLink(options?: LinkOptions) {
    const profile = settings.value
    const managementId = state.value?.managementId
    if (!profile || !item.value || item.value.disabled || !managementId || !state.value?.running || locked.value || dirty.value) return
    const intent = { resource: snapshot(item.value), host: profile.host, port: profile.port, access: profile.access, managementId }
    return run('link', () => issueLink(intent, options))
  }

  function selectResource(index: number) {
    if (pending.value || !settings.value || selected.value === index) return
    choose(settings.value.resources[index])
    notice.value = ''
    error.value = ''
  }

  // Quit holds the command slot until draining finishes. Escalation must not
  // replace that pending action or take away the transfer controls.
  async function interruptExit() {
    const attempt = exitInterrupt.value = Symbol()
    stopIntent.value = undefined
    error.value = ''
    try {
      await control.command('stop-now', lifetime.signal)
      if (exitInterrupt.value === attempt) stopIntent.value = 'interrupt'
    } catch (reason) {
      if (exitInterrupt.value !== attempt || lifetime.signal.aborted) return
      // The interruption may have taken effect even if its reply was lost.
      // Quit suspends state polling, so the previous wait is no longer evidence.
      stopIntent.value = 'unknown'
      fail(reason instanceof ControlError ? reason : new ControlError(retryStop))
    } finally {
      if (exitInterrupt.value === attempt) exitInterrupt.value = undefined
    }
  }

  function stop(now = false) {
    if (now === true) {
      if (interruptDisabled.value) return
      if (quitInFlight.value) return interruptExit()
    } else if (busy.value || locked.value) return
    if (!locked.value && state.value?.active && panel.value !== 'stop') return open('stop')
    const action = now === true ? 'stop-now' : 'stop'
    return run(action, async () => {
      if (action === 'stop' && state.value?.active) stopIntent.value = 'wait'
      await control.command(action, lifetime.signal)
      if (action === 'stop-now') stopIntent.value = 'interrupt'
      link.value = undefined
      if (panel.value !== 'transfers') closePanel()
      drainStep = 0
      await readState()
    })
  }

  function quit() {
    return run('quit', async () => {
      // The active count is only a snapshot. Keep transfer controls available
      // until the server acknowledges that it has finished draining.
      link.value = undefined
      quitInFlight.value = true
      panel.value = waitingForExit.value ? 'transfers' : undefined
      if (state.value?.running && !locked.value) stopIntent.value = 'wait'
      try {
        await control.command('quit', lifetime.signal)
      } finally {
        quitInFlight.value = false
      }
      if (lifetime.signal.aborted) return
      exited.value = true
      reset()
      state.value = undefined
      storage.value = undefined
      system.value = undefined
      clearSession()
    })
  }

  function toggleIntegration(key: 'autostart' | 'contextMenu') {
    const current = system.value
    if (!current?.[`${key}Supported`] || locked.value) return
    return run('integration', async () => {
      await control.integration(key, !current[key])
      if (system.value) system.value = { ...system.value, [key]: !current[key] }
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
    state, storage, settings, system, pending, locked, busy, dirty, hasDrafts, error, connectionError: connectionAlert, expired, exited,
    selected, item, pendingResource, pendingOriginal, sharePath, panel, editing, waitingForExit, stopStatus, interruptDisabled,
    acceptPending, ignorePending, offerImport, folderDrop, importCopy, importFiles, importFile, importedPath, notice, undoable, undoAddition,
    refresh, open, discard, fail, switchAccess, selectResource, editResource, saveResource, saveAudience, staleSnapshot, setHost, setStorage,
    save, start, generateLink, stop, quit, toggleIntegration,
  }
}
