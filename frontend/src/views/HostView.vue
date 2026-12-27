<script setup lang="ts">
import { computed, inject, nextTick, ref, watch } from 'vue'
import { routerKey } from 'vue-router'
import AppIcon from '@/components/AppIcon.vue'
import LightField from '@/design-system/LightField.vue'
import ThemeSwitch from '@/design-system/ThemeSwitch.vue'
import FileGlyph from '@/features/files/FileGlyph.vue'
import HostAccess from '@/features/host/HostAccess.vue'
import HostAudienceDialog from '@/features/host/HostAudienceDialog.vue'
import HostDialog from '@/features/host/HostDialog.vue'
import HostIcon from '@/features/host/HostIcon.vue'
import HostLink from '@/features/host/HostLink.vue'
import HostManagement from '@/features/host/HostManagement.vue'
import HostTransfers from '@/features/host/HostTransfers.vue'
import ReleaseCheck from '@/features/host/ReleaseCheck.vue'
import ResourceEditor from '@/features/host/ResourceEditor.vue'
import ServiceSettings from '@/features/host/ServiceSettings.vue'
import StoragePanel from '@/features/host/StoragePanel.vue'
import { control, takeLaunchKey, type Resource } from '@/features/host/control'
import { boundOrigin, isLoopback, localOrigin, permissionLabel, resourceNotice, shareKind } from '@/features/host/sharing'
import { useHost } from '@/features/host/useHost'
import '@/features/host/host.css'

const {
  state, storage, settings, system, pending, locked, busy, hasDrafts, error, connectionError, expired, exited,
  selected, item, pendingResource, pendingOriginal, sharePath, panel, editing, waitingForExit, stopStatus, interruptDisabled, acceptPending, ignorePending, offerImport,
  folderDrop, importCopy, importFiles, importedPath, notice, undoable, undoAddition, refresh, open, fail, switchAccess, selectResource,
  saveResource, saveAudience, staleSnapshot, setStorage, save, start, generateLink, stop, quit, toggleIntegration,
} = useHost(takeLaunchKey())
const router = inject(routerKey, null)
if (router?.currentRoute.value.hash.startsWith('#key=')) void router.replace({ hash: '', query: router.currentRoute.value.query })

const files = ref<HTMLInputElement>()
const resourceList = ref<HTMLUListElement>()
const transferButton = ref<HTMLButtonElement>()
const dragging = ref(false)
const toggling = ref(false)
const query = ref('')
const sorted = ref(false)
const preferred = ref('')
const accessSettings = ref(false)
function openSettings(access = false) {
  accessSettings.value = access
  open('settings')
}
const blocked = computed(() => connectionError.value || (locked.value ? '正在停止共享，请稍后重试。' : ''))
const additionImpact = computed(() => state.value ? resourceNotice(state.value, false) : '')
const resourceAction = computed(() => {
  const resource = settings.value?.resources[editing.value]
  if (!resource || !state.value) return
  const impact = resourceNotice(state.value, !resource.disabled)
  if (panel.value === 'remove') return {
    title: '移除共享内容？', label: '确认移除', impact,
    text: `将「${resource.name}」移出列表。本机文件会保留。`,
    confirm: () => saveResource(),
  }
  if (panel.value === 'toggle') return {
    title: resource.disabled ? '恢复共享这项内容？' : '暂停共享这项内容？',
    label: resource.disabled ? '确认恢复' : '确认暂停', impact,
    text: resource.disabled ? `将重新共享「${resource.name}」。` : `暂停「${resource.name}」后，其他设备将看不到这个共享入口。其他共享位置仍按原设置开放。`,
    confirm: () => saveResource({ ...resource, disabled: !resource.disabled }),
  }
})
const addresses = computed(() => [...new Set((state.value?.addresses || []).map(localOrigin).filter(Boolean))])
const origin = computed(() => {
  const current = state.value
  if (!current?.running || locked.value || connectionError.value || pending.value === 'quit') return ''
  const candidates = addresses.value
  if (candidates.includes(preferred.value)) return preferred.value
  return boundOrigin(current.settings, candidates) || candidates.find(addr => !isLoopback(addr)) || candidates[0] || ''
})
const importHint = computed(() => {
  const current = state.value
  if (!undoable.value?.imported || !current || busy.value || current.stopping || current.error) return ''
  if (!current.running) return '要让其他设备下载，请先开启共享。'
  if (!origin.value || isLoopback(origin.value)) return '' // 连接卡已显示网络设置或地址不可用的提示。
  return '在手机的共享首页点文件旁的「下载」。'
})
const managed = computed(() => {
  const name = panel.value
  return name === 'accounts' || name === 'activity' || name === 'messages' || name === 'links' || name === 'inbox' ? name : undefined
})
const tools = [
  ['messages', '消息', 'message-circle'], ['links', '链接', 'link'], ['activity', '近期访问', 'history'], ['accounts', '账号', 'users'],
] as const
const rows = computed(() => {
  const match = query.value.trim().toLocaleLowerCase()
  const result = (settings.value?.resources || []).map((resource, index) => ({ resource, index }))
    .filter(({ resource }) => [resource.name, resource.path].some(text => text.toLocaleLowerCase().includes(match)))
  if (sorted.value) result.sort((a, b) => a.resource.name.localeCompare(b.resource.name, 'zh-CN', { numeric: true }))
  return result
})
watch(() => state.value?.managementId, () => { preferred.value = '' })
watch(() => state.value?.settings.mode, () => { query.value = '' })
watch([item, origin, pending], () => {
  if (panel.value !== 'link' || pending.value || (shareKind(item.value) && origin.value)) return
  const problem = error.value
  open()
  error.value = problem
})

// Only explicit, confirmed actions locate a row. Polling may replace every
// resource object, and viewing a pending file may not change selection at all.
async function locateResources(result: Promise<Resource[] | undefined> | undefined) {
  const targets = await result
  if (!targets?.length || targets[0] !== item.value || panel.value) return
  if (query.value) {
    const visible = new Set(rows.value.map(row => row.resource))
    if (targets.some(target => !visible.has(target))) query.value = ''
  }
  await nextTick()
  if (targets[0] !== item.value || panel.value) return
  const row = resourceList.value?.querySelector<HTMLElement>('.hd-item.is-selected')
  row?.querySelector<HTMLButtonElement>('.hd-resource')?.focus({ preventScroll: true })
  row?.scrollIntoView({ block: 'nearest' })
}

function confirmPending(event: MouseEvent) {
  if (event.currentTarget instanceof HTMLButtonElement && event.currentTarget.isConnected) {
    return locateResources(acceptPending())
  }
}

const canDrop = computed(() => !!state.value && !locked.value && !busy.value && !panel.value)
watch(canDrop, allowed => { if (!allowed) dragging.value = false })
function dragOver(event: DragEvent) {
  const data = event.dataTransfer
  if (!data || (!data.types?.includes('Files') && !Array.from(data.items ?? []).some(item => item.kind === 'file'))) return
  event.preventDefault()
  dragging.value = canDrop.value
  data.dropEffect = dragging.value ? 'copy' : 'none'
}
function drop(event: DragEvent) {
  dragging.value = false
  const data = event.dataTransfer
  if (!data || !canDrop.value) return
  const items = Array.from(data.items ?? []).filter(item => item.kind !== 'string')
  if (!items.length && !data.files?.length && !data.types?.includes('Files')) return
  offerImport(data.files, items, event.isTrusted)
}
function applyResource(resource: Resource, dropId?: string) {
  return locateResources(saveResource(resource, dropId))
}
function selectFiles() {
  if (!files.value) return
  if (files.value.files?.length) offerImport(files.value.files)
  files.value.value = ''
}
async function toggleResource(resource: Resource, index: number) {
  if (busy.value || locked.value || toggling.value || panel.value || settings.value?.resources[index] !== resource) return
  if (!resource.disabled || additionImpact.value) return open('toggle', index)
  toggling.value = true
  open('edit', index)
  try {
    if (editing.value === index) await saveResource({ ...resource, disabled: false })
  } finally {
    // Inline toggles use the same snapshot gate as editing, without flashing the editor.
    if (panel.value === 'edit') {
      const problem = error.value
      open()
      error.value = problem
    }
    toggling.value = false
  }
}
function openLink(index: number) {
  if (busy.value || locked.value || !origin.value) return
  selectResource(index)
  if (selected.value === index && shareKind(item.value)) open('link')
}
async function reveal(resource: Resource) {
  if (resource.disabled || !resource.id || busy.value || locked.value) return
  try { await control.reveal(resource.id) } catch (e) { fail(e) }
}
async function closeTransfers() {
  open()
  await nextTick()
  transferButton.value?.focus({ preventScroll: true })
}
</script>

<template>
  <main id="main-content" class="host-desk" tabindex="-1" data-route-focus
    @dragenter.capture="dragOver" @dragover.capture="dragOver" @dragleave="!$event.relatedTarget && (dragging = false)" @drop.capture.prevent="drop">
    <LightField />
    <div class="hd-shell">
      <header class="hd-top hd-row">
        <div class="hd-brand"><img src="/workbench-mark.svg" alt="" width="43" height="43" /><h1>文件传输台</h1></div>
        <div class="hd-top-actions">
          <ThemeSwitch />
          <button v-if="state" type="button" class="hd-button hd-settings-button" aria-label="设置" title="设置" :disabled="locked || busy" @click="openSettings()">
            <AppIcon name="sliders" :size="19" /><span>设置</span>
          </button>
        </div>
      </header>

      <template v-if="state && settings">
        <section v-if="system?.pendingFile" class="hd-banner" aria-label="待分享文件">
          <FileGlyph :name="system.pendingFile" /><div><strong>待分享文件</strong><p>{{ system.pendingFile }}</p>
            <small id="hd-pending-hint">
              <template v-if="pendingResource">{{ pendingResource.disabled ? '已在共享列表，仍处于暂停状态。' : '已在共享列表' }}</template>
              <template v-else>直接共享所选文件供下载，不另存副本。{{ additionImpact }}</template>
            </small>
          </div>
          <div class="hd-actions">
            <button type="button" class="hd-button" :disabled="!!pending || !!panel || waitingForExit" @click="ignorePending">忽略</button>
            <button :key="JSON.stringify([state.managementId, state.settings.mode, state.settings.access, state.settings.revision, system.pendingFile, pendingResource?.id])"
              type="button" class="hd-primary" aria-describedby="hd-pending-hint" :disabled="busy || locked || !!panel" @click="confirmPending">{{ pendingResource ? '在列表中查看' : '添加到共享文件' }}</button>
          </div>
        </section>
        <div v-if="notice" class="hd-banner" role="status">
          <HostIcon name="check" /><div><p>{{ notice }}{{ importHint }}</p>
            <small v-if="undoable" id="hd-undo-impact">撤销只移除本次添加的共享项，不删除本机文件。<template v-if="state.running">撤销后，{{ resourceNotice(state, true) }}</template></small>
          </div>
          <button v-if="undoable" :key="undoable.revision" type="button" class="hd-button" aria-describedby="hd-undo-impact" :disabled="busy || locked || !!panel" @click="undoAddition">撤销添加</button>
          <button type="button" class="hd-icon-button" aria-label="关闭提示" @click="notice = ''"><AppIcon name="close" :size="17" /></button>
        </div>
        <div v-if="connectionError || (!panel && (error || state.error))" class="hd-error hd-row" role="alert">
          <span>{{ connectionError || error || state.error }}</span>
          <button v-if="connectionError" class="hd-inline" type="button" @click="refresh">重试</button>
        </div>
        <div class="hd-workspace">
          <HostAccess :state="state" :pending="pending" :stop-status="stopStatus" :disconnected="!!connectionError" :addresses="addresses" :origin="origin"
            @start="start()" @stop="stop()" @select="preferred = $event" @transmit="open('transfers')" @network="openSettings()" />
          <section class="hd-library hd-pane ft-glass" :class="{ 'is-dragging': dragging }" aria-labelledby="hd-library-title">
            <div class="hd-tabs" role="group" aria-label="文件与传输">
              <h2 id="hd-library-title">共享文件<small aria-hidden="true">{{ settings.resources.length }}</small></h2>
              <button type="button" :disabled="locked || busy" @click="open('inbox')">收件箱</button>
              <button ref="transferButton" type="button" aria-label="传输" :disabled="busy && !waitingForExit" @click="open('transfers')">
                传输<small v-if="state.active" aria-live="polite">{{ state.active }}</small>
              </button>
            </div>
            <div v-if="(waitingForExit || locked) && panel !== 'transfers'" class="hd-row hd-draining">
              <span data-testid="host-draining" role="status">{{ stopStatus }}</span>
              <button class="hd-inline hd-cancel" type="button" :disabled="interruptDisabled" @click="stop(true)">{{ waitingForExit ? '立即停止并退出' : '立即停止共享' }}</button>
            </div>
            <div class="hd-toolbar">
              <label class="hd-search"><HostIcon name="search" :size="17" /><input v-model="query" type="search" placeholder="名称或路径" aria-label="搜索名称或路径" /></label>
              <button class="hd-icon-button" type="button" aria-label="按名称排序" :aria-pressed="sorted" :title="sorted ? '恢复原顺序' : '按名称排序'" @click="sorted = !sorted"><HostIcon name="sort" :size="20" /></button>
              <button type="button" class="hd-add" aria-label="添加共享内容" :disabled="busy || locked" @click="open('add')"><HostIcon name="add" :size="18" />添加<span>共享内容</span></button>
            </div>
            <ul v-if="rows.length" ref="resourceList" class="hd-items" aria-label="共享文件">
              <li v-for="{ resource, index } in rows" :key="resource.id || index" class="hd-item" data-testid="host-resource"
                :class="{ 'is-selected': selected === index, 'is-disabled': resource.disabled }">
                <button class="hd-resource" type="button" :aria-label="resource.name" :aria-describedby="`hd-scope-${index}`" :aria-pressed="selected === index" :disabled="busy" :title="resource.path" @click="selectResource(index)">
                  <FileGlyph :name="resource.name" :directory="resource.type === 'directory'" />
                  <span class="hd-item-copy"><strong :id="`hd-item-${index}`">{{ resource.name }}</strong><small :id="`hd-scope-${index}`">{{ resource.disabled ? '已暂停 · ' : '' }}{{ resource.accountAccess?.mode === 'selected' ? '指定账号和管理员 · ' : '' }}{{ permissionLabel(resource, settings.mode) }}</small>
                    <span v-if="selected === index" :title="resource.path">{{ resource.path }}</span>
                  </span>
                </button>
                <div class="hd-item-tools">
                  <label v-if="resource.allowDownload || resource.allowUpload" class="hd-switch" :title="resource.disabled ? '恢复共享' : '暂停共享'">
                    <input class="ft-switch" role="switch" type="checkbox" :aria-label="`共享 ${resource.name}`" :checked="!resource.disabled" :disabled="busy || locked" @click.prevent="toggleResource(resource, index)" />
                  </label>
                  <button v-if="state.running && shareKind(resource)" class="hd-icon-button hd-link" type="button" :aria-label="resource.type === 'file' ? '生成下载链接' : '生成收件链接'"
                    :aria-describedby="`hd-item-${index}`" :title="resource.type === 'file' ? '生成下载链接' : '生成收件链接'" :disabled="busy || locked || !origin" @click="openLink(index)"><AppIcon name="link" :size="18" /></button>
                  <button v-if="!resource.disabled" class="hd-icon-button" type="button" :aria-describedby="`hd-item-${index}`" aria-label="编辑" title="编辑" :disabled="busy || locked" @click="open('edit', index)"><HostIcon name="edit" :size="17" /></button>
                  <button v-else-if="settings.access === 'accounts'" class="hd-icon-button" type="button" :aria-describedby="`hd-item-${index}`" aria-label="更改访问范围" title="更改访问范围" :disabled="busy || locked" @click="open('audience', index)"><AppIcon name="users" :size="17" /></button>
                  <button class="hd-icon-button hd-remove" type="button" :aria-describedby="`hd-item-${index}`" aria-label="移除" title="移除" :disabled="busy || locked" @click="open('remove', index)"><AppIcon name="trash" :size="17" /></button>
                </div>
                <button v-if="selected === index && !resource.disabled" class="hd-inline hd-reveal" type="button" :disabled="busy || locked" @click="reveal(resource)">
                  <HostIcon name="external" :size="14" />{{ resource.type === 'file' ? '在文件夹中显示' : '打开文件夹' }}
                </button>
              </li>
            </ul>
            <div v-else class="hd-empty"><AppIcon name="folder" :size="31" />{{ query ? '没有找到匹配的共享内容' : '还没有添加共享内容' }}</div>
            <input ref="files" data-testid="host-import" type="file" hidden multiple @change="selectFiles" />
            <button class="hd-dropzone" type="button" :disabled="busy || locked" @click="files?.click()">
              <span><HostIcon name="upload" :size="21" /></span>{{ dragging ? '松开后确认共享内容' : '拖入文件或文件夹，点此导入文件副本' }}
            </button>
          </section>
        </div>
        <footer class="hd-bottom hd-row">
          <nav class="hd-shortcuts" aria-label="共享管理">
            <button v-for="[key, label, icon] in tools" :key="key" class="hd-inline" type="button" :disabled="busy || locked" @click="open(key)">
              <AppIcon :name="icon" :size="17" />{{ label }}
            </button>
          </nav>
          <div class="hd-bottom-actions">
            <small v-if="system?.version">{{ system.version }}</small>
            <button class="hd-inline" type="button" :disabled="busy" @click="open('update')">检查更新</button>
            <button class="hd-inline hd-power" type="button" :disabled="busy" @click="open('quit')"><HostIcon name="power" :size="16" />退出程序</button>
          </div>
        </footer>
        <ResourceEditor v-if="(panel === 'edit' && !toggling) || panel === 'add' || panel === 'add-folder'" :state="state" :resource="settings.resources[editing]"
          :dropped-folder="panel === 'add-folder'" :folder-drop="folderDrop"
          :inbox="state.inbox" :blocked="blocked" :pending="!!pending" :problem="error" @close="open()" @apply="applyResource" />
        <ServiceSettings v-else-if="panel === 'settings'" :settings="settings" :state="state" :system="system" :storage="storage" :pending="pending" :blocked="blocked"
          :initial-access="accessSettings" :error="error" @commit="save(false, $event)" @access="switchAccess" @storage="open('storage')" @close="open()" @toggle="toggleIntegration" />
        <HostTransfers v-else-if="panel === 'transfers'" :waiting-for-exit="waitingForExit" :stopping="locked" :stop-status="stopStatus" :pending="interruptDisabled" :error="connectionError || error"
          @close="closeTransfers" @refresh="refresh" @interrupt="stop(true)" />
        <HostManagement v-else-if="managed" :key="managed" :page="managed" :state="state" :blocked="blocked" @close="open()" @settings="openSettings(true)" @fail="fail" />
        <HostLink v-else-if="panel === 'link' && item" :item="item" :origin="origin" :path="sharePath" :generate="generateLink" :pending="!!pending" :error="error || blocked" @close="open()" />
        <ReleaseCheck v-else-if="panel === 'update'" :version="system?.version" @close="open()" />
        <HostAudienceDialog v-else-if="panel === 'import' || panel === 'audience' || panel === 'original'" :key="panel" :state="state"
          :resource="pendingOriginal ?? settings.resources[editing]" :files="importFiles" :copied="!!importedPath" :pending="!!pending"
          :problem="error" :blocked="blocked" :stale="staleSnapshot()" @close="open()"
          @import="locateResources(importCopy($event))" @apply="locateResources(saveAudience($event))" />
        <HostDialog v-else-if="resourceAction || panel === 'stop'" :title="resourceAction?.title ?? '停止共享？'" :pending="!!pending" @close="open()">
          <template v-if="resourceAction">
            <p>{{ resourceAction.text }}</p>
            <p v-if="resourceAction.impact">{{ resourceAction.impact }}</p>
          </template>
          <p v-else-if="connectionError || pending === 'stop' || pending === 'stop-now'" role="status">{{ stopStatus }}</p>
          <p v-else>立即停止会中断 {{ state.active }} 项传输。</p>
          <p v-if="error || connectionError" role="alert" class="hd-error">{{ error || connectionError }}</p>
          <div class="hd-actions">
            <button class="hd-button" type="button" :disabled="!!pending" data-initial-focus @click="open()">取消</button>
            <button v-if="resourceAction" class="hd-primary" :class="{ 'hd-stop': panel === 'remove' || !settings.resources[editing]?.disabled }"
              type="button" :disabled="busy || locked" @click="resourceAction.confirm()">{{ resourceAction.label }}</button>
            <template v-else>
              <button class="hd-button hd-cancel" type="button" :disabled="interruptDisabled" @click="stop(true)">立即停止</button>
              <button class="hd-primary" type="button" :disabled="busy" @click="stop()">等待传输完成</button>
            </template>
          </div>
        </HostDialog>
      </template>
      <section v-else-if="!storage || storage.root" class="hd-standby ft-glass" role="status">
        <HostIcon v-if="exited" name="power" :size="38" /><AppIcon v-else :name="connectionError ? 'wifi-off' : 'monitor'" :size="38" />
        <h2>{{ exited ? '程序已退出' : expired ? '请重新打开文件传输台' : connectionError ? '无法连接本机' : '正在连接本机…' }}</h2>
        <p v-if="exited">可以关闭这个页面了。</p><p v-else-if="connectionError">{{ connectionError }}</p>
        <button v-if="connectionError && !expired" type="button" class="hd-button" @click="refresh">重新连接</button>
      </section>
      <StoragePanel v-if="storage && panel !== 'quit' && (!storage.root || panel === 'storage')" :storage="storage" :pending="!!pending" :error="error || connectionError"
        @close="open()" @save="setStorage" @quit="open('quit')" />
      <HostDialog v-if="panel === 'quit'" title="退出文件传输台？" :pending="!!pending" @close="open()">
        <p v-if="state?.stopping">共享停止后将退出程序。</p>
        <p v-else-if="state?.active">将停止接收新请求，等 {{ state.active }} 项传输完成后退出。</p>
        <p v-else-if="state?.running">其他设备将无法继续访问。</p>
        <p v-else>再次使用时，请重新打开文件传输台。</p>
        <p v-if="hasDrafts">尚未保存的更改会丢失。</p>
        <div class="hd-actions">
          <button class="hd-button" type="button" data-initial-focus @click="open()">取消</button>
          <button class="hd-primary hd-stop" type="button" :disabled="busy" @click="quit">确认退出</button>
        </div>
      </HostDialog>
    </div>
  </main>
</template>
