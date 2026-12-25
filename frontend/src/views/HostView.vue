<script setup lang="ts">
import { computed, inject, nextTick, ref } from 'vue'
import { routerKey } from 'vue-router'
import AppIcon from '@/components/AppIcon.vue'
import ThemeSwitch from '@/design-system/ThemeSwitch.vue'
import HostAccess from '@/features/host/HostAccess.vue'
import HostDialog from '@/features/host/HostDialog.vue'
import HostIcon from '@/features/host/HostIcon.vue'
import HostTransfers from '@/features/host/HostTransfers.vue'
import ReleaseCheck from '@/features/host/ReleaseCheck.vue'
import ResourceEditor from '@/features/host/ResourceEditor.vue'
import ServiceSettings from '@/features/host/ServiceSettings.vue'
import { takeLaunchKey } from '@/features/host/control'
import { interfaceName, permissionLabel, shareKind } from '@/features/host/sharing'
import { useHost } from '@/features/host/useHost'
import { formatBytes } from '@/utils'
import '@/features/host/host.css'

const {
  state, settings, system, pending, locked, busy, dirty, hasDrafts, error, connectionError, expired, exited,
  selected, item, sharePath, panel, editing, startAfterSave, waitingForExit,
  acceptPending, ignorePending, offerImport, importCopy, importFile, importedPath, notice,
  refresh, open, switchMode, selectResource, editResource, setHost, save, generateLink, stop, quit, toggleIntegration,
} = useHost(takeLaunchKey())

const router = inject(routerKey, null)
if (router?.currentRoute.value.hash.startsWith('#key=')) void router.replace({ hash: '', query: router.currentRoute.value.query })

const quick = computed(() => settings.value?.mode === 'quick')
const fileInput = ref<HTMLInputElement>()
const transferButton = ref<HTMLButtonElement>()
async function closeTransfers() {
  open()
  // The original quit button is disabled while the server drains.
  if (waitingForExit.value) {
    await nextTick()
    transferButton.value?.focus({ preventScroll: true })
  }
}
const dragging = ref(false)
function dragOver(event: DragEvent) {
  if (!event.dataTransfer?.types.includes('Files')) return
  event.preventDefault()
  dragging.value = quick.value && !locked.value && !busy.value && !panel.value
  event.dataTransfer.dropEffect = dragging.value ? 'copy' : 'none'
}
function drop(event: DragEvent) {
  dragging.value = false
  if (!event.dataTransfer?.files.length) return
  const entry = event.dataTransfer.items?.[0]?.webkitGetAsEntry?.()
  offerImport(event.dataTransfer.files, entry?.isDirectory)
}
function selectFile() {
  if (!fileInput.value) return
  if (fileInput.value.files?.length) offerImport(fileInput.value.files)
  fileInput.value.value = ''
}
const blocked = computed(() => connectionError.value || (locked.value ? '请先停止服务，再修改设置。' : ''))
const hosts = computed(() => [...new Set(['127.0.0.1', ...state.value?.interfaces ?? [], '0.0.0.0', settings.value?.host || '127.0.0.1'])])
const canStart = computed(() => !quick.value || settings.value?.resources.some(resource => shareKind(resource)))
const actionLabel = computed(() => {
  if (pending.value === 'quit') return '正在退出…'
  if (pending.value === 'start') return '正在启动…'
  if (pending.value === 'stop' || state.value?.stopping) return '正在停止…'
  if (locked.value) return quick.value ? '停止共享' : '停止服务'
  if (dirty.value) return '保存并启动'
  return quick.value ? '开始共享' : '启动服务'
})
const confirmation = computed(() => {
  if (panel.value === 'remove') return { title: '移除共享内容？', action: '移除', confirm: () => editResource() }
  if (panel.value === 'quit') return { title: '退出文件传输台？', action: '退出程序', confirm: quit }
  return { title: '停止服务？', action: '停止服务', confirm: stop }
})
</script>

<template>
  <main id="main-content" class="host-desk" tabindex="-1" data-route-focus
    @dragover="dragOver" @dragleave="dragging = false" @drop.prevent="drop">
    <div class="hd-shell">
      <header class="hd-top hd-row">
        <div class="hd-brand">
          <img src="/workbench-mark.svg" alt="" width="44" height="44" />
          <h1>文件传输台</h1>
          <span>本机控制中心</span>
        </div>
        <div class="hd-top-actions">
          <ThemeSwitch />
          <button v-if="state" type="button" class="hd-button hd-settings-button" aria-label="服务设置"
            :title="blocked || '服务设置'" :disabled="locked || busy" @click="open('settings')">
            <AppIcon name="sliders" :size="18" /><span>服务设置</span>
          </button>
        </div>
      </header>

      <template v-if="state && settings">
        <section v-if="system?.pendingFile" class="hd-banner" aria-label="待分享文件">
          <AppIcon name="file" />
          <div>
            <strong>待分享文件</strong>
            <p>{{ system.pendingFile }}</p>
            <small v-if="locked">请先停止服务，再添加到快速共享。</small>
          </div>
          <div class="hd-row">
            <button type="button" class="hd-button" :disabled="!!pending" @click="ignorePending">忽略</button>
            <button type="button" class="hd-primary" :disabled="busy || locked" @click="acceptPending">添加到快速共享</button>
          </div>
        </section>
        <div v-if="notice" class="hd-banner" role="status">
          <HostIcon name="check" /><p>{{ notice }}</p>
          <button type="button" class="hd-icon-button" aria-label="关闭提示" @click="notice = ''"><AppIcon name="close" :size="17" /></button>
        </div>
        <div v-if="connectionError || (!panel && (error || state.error))" class="hd-error hd-row" role="alert">
          <span>{{ connectionError || error || state.error }}</span>
          <button v-if="connectionError" class="hd-inline" type="button" @click="refresh">重试</button>
        </div>
        <div class="hd-workspace">
          <section class="hd-library hd-pane" :class="{ 'is-dragging': dragging }" aria-labelledby="hd-library-title">
            <div class="hd-segments" role="group" aria-label="共享模式">
              <button type="button" :aria-pressed="quick" :disabled="locked || busy" @click="switchMode('quick')">
                <HostIcon name="quick" />快速共享
              </button>
              <button type="button" :aria-pressed="!quick" :disabled="locked || busy" @click="switchMode('server')">
                <HostIcon name="server" />长期服务
              </button>
            </div>
            <div class="hd-library-title hd-row">
              <h2 id="hd-library-title">共享内容<span>{{ settings.resources.length }}</span></h2>
              <button v-if="!locked" type="button" class="hd-add" aria-label="添加共享内容" :disabled="busy" @click="open('add')">
                <HostIcon name="add" :size="17" />添加
              </button>
            </div>
            <p class="hd-tip">{{ quick ? '一次分享一项，目录仅用于收件。' : '登录后可按权限访问以下内容。' }}</p>
            <ul v-if="settings.resources.length" class="hd-items">
              <li v-for="(resource, index) in settings.resources" :key="resource.id || `draft-${index}`"
                class="hd-item" :class="{ 'is-selected': quick && selected === index }">
                <component :is="quick ? 'button' : 'div'" class="hd-resource" :type="quick ? 'button' : undefined"
                  :aria-pressed="quick ? selected === index : undefined" :disabled="quick && busy || undefined"
                  :title="resource.path" @click="quick && selectResource(index)">
                  <span class="hd-media" :class="`hd-${resource.type}`">
                    <AppIcon :name="resource.type === 'file' ? 'file' : 'folder'" :size="23" />
                  </span>
                  <span class="hd-item-copy">
                    <strong>{{ resource.name }}</strong>
                    <span>{{ resource.path }}</span>
                    <small>{{ permissionLabel(resource, settings.mode) }}</small>
                  </span>
                </component>
                <div v-if="!locked" class="hd-item-tools">
                  <button type="button" class="hd-icon-button" :aria-label="`编辑${resource.name}`" title="编辑" :disabled="busy" @click="open('edit', index)">
                    <HostIcon name="edit" :size="16" />
                  </button>
                  <button type="button" class="hd-icon-button hd-remove" :aria-label="`移除${resource.name}`" title="移除" :disabled="busy" @click="open('remove', index)">
                    <AppIcon name="trash" :size="17" />
                  </button>
                </div>
                <HostIcon v-else-if="quick && selected === index" class="hd-selection" name="check" />
              </li>
            </ul>
            <div v-else class="hd-empty">
              <AppIcon name="inbox" :size="33" />
              <span>{{ quick ? '添加一个文件或收件目录' : '尚未添加共享内容' }}</span>
            </div>
            <template v-if="quick && !locked">
              <input ref="fileInput" type="file" hidden @change="selectFile" />
              <button class="hd-dropzone" type="button" :disabled="busy" @click="fileInput?.click()">
                <AppIcon name="arrow-up" :size="17" />{{ dragging ? '松开后确认导入' : '拖入文件，或点此导入副本' }}
              </button>
            </template>
            <div class="hd-launcher">
              <p v-if="waitingForExit" class="hd-lock"><HostIcon name="power" :size="15" />正在等待当前传输完成。</p>
              <p v-else-if="locked" class="hd-lock"><HostIcon name="lock" :size="15" />请先停止服务，再修改设置。</p>
              <div v-else-if="!quick && !state.adminConfigured" class="hd-row hd-setup">
                <span>首次启动需设置管理员密码</span>
                <button class="hd-inline" type="button" :disabled="busy" @click="open('settings')">去设置</button>
              </div>
              <div class="hd-binding">
                <label>监听 IP
                  <span class="hd-ip-field">
                    <HostIcon name="wifi" />
                    <select aria-label="监听 IP" :disabled="busy || locked" :value="settings.host" @change="setHost(($event.target as HTMLSelectElement).value)">
                      <option v-for="ip in hosts" :key="ip" :value="ip">{{ interfaceName(ip) === ip ? ip : `${interfaceName(ip)} · ${ip}` }}</option>
                    </select>
                    <AppIcon name="chevron-down" :size="16" />
                  </span>
                </label>
                <div class="hd-field">
                  <span>端口</span>
                  <button type="button" class="hd-port" :aria-label="`设置端口，当前 ${settings.port}`" :disabled="locked || busy" @click="open('settings')">{{ settings.port }}</button>
                </div>
              </div>
              <div class="hd-launch-actions">
                <button v-if="dirty" class="hd-button" type="button" :disabled="busy" @click="save(false)">{{ pending === 'save' ? '保存中…' : '保存更改' }}</button>
                <button class="hd-primary" :class="{ 'hd-stop': locked }" type="button" :disabled="busy || state.stopping || (!locked && !canStart)"
                  @click="locked ? stop() : save(true)">
                  <HostIcon :name="locked ? 'stop' : 'play'" :size="16" />{{ actionLabel }}
                </button>
              </div>
            </div>
          </section>

          <HostAccess :state="state" :settings="settings" :item="item" :share-path="sharePath" :pending="pending"
            :disconnected="!!connectionError" @generate="generateLink" @host="setHost" />
        </div>

        <footer class="hd-bottom hd-row">
          <button ref="transferButton" class="hd-activity" type="button" :disabled="busy && !waitingForExit" @click="open('transfers')">
            <AppIcon name="pulse" />{{ waitingForExit ? '查看传输' : '正在传输' }}
            <strong v-if="!waitingForExit" aria-live="polite">{{ connectionError ? '—' : state.active }}</strong>
            <AppIcon name="chevron-down" :size="14" />
          </button>
          <div class="hd-bottom-actions">
            <small v-if="system?.version">{{ system.version }}</small>
            <button class="hd-inline" type="button" :disabled="busy" @click="open('update')">检查更新</button>
            <button class="hd-power" type="button" :disabled="busy" @click="open('quit')"><HostIcon name="power" :size="16" />退出程序</button>
          </div>
        </footer>

        <ResourceEditor v-if="panel === 'add' || panel === 'edit'" :resource="settings.resources[editing]" :mode="settings.mode"
          :inbox="settings.mode === state.settings.mode ? state.inbox : ''" :blocked="blocked" @close="open()" @apply="editResource" />
        <ServiceSettings v-else-if="panel === 'settings'" :settings="settings" :state="state" :system="system" :pending="pending" :blocked="blocked"
          :error="error" :start="startAfterSave" :commit="value => save(startAfterSave, value)" @close="open()" @toggle="toggleIntegration" />
        <HostTransfers v-else-if="panel === 'transfers'" :waiting-for-exit="waitingForExit" @close="closeTransfers" @refresh="refresh" />
        <ReleaseCheck v-else-if="panel === 'update'" :version="system?.version" @close="open()" />
        <HostDialog v-else-if="panel === 'import' && importFile" title="导入文件副本？" :pending="!!pending" @close="open()">
          <div class="hd-confirm">
            <strong>{{ importFile.name }}</strong>
            <p v-if="importedPath">副本已创建，尚未添加到共享列表：{{ importedPath }}</p>
            <p v-else>文件将复制到文件传输台的数据目录，额外占用约 {{ formatBytes(importFile.size) }}。快速共享使用的是副本。</p>
            <small v-if="dirty">当前快速共享的其他更改也会一并保存。</small>
            <p v-if="error || blocked" class="hd-error" role="alert">{{ error || blocked }}</p>
          </div>
          <div class="hd-actions">
            <button type="button" class="hd-button" :disabled="!!pending" data-initial-focus @click="open()">取消</button>
            <button type="button" class="hd-primary" :disabled="busy || locked" @click="importCopy">{{ pending ? '正在导入…' : importedPath ? '重试添加' : '复制并添加' }}</button>
          </div>
        </HostDialog>
        <HostDialog v-else-if="panel" :title="confirmation.title" :pending="!!pending" @close="open()">
          <div class="hd-confirm">
            <p v-if="panel === 'remove'">「{{ settings.resources[editing]?.name }}」将从共享列表移除。本机文件会保留。</p>
            <template v-else>
              <p v-if="state.active">将停止接收新请求，等待当前 {{ state.active }} 项传输完成。</p>
              <p v-else-if="locked">其他设备将无法继续访问。</p>
              <p v-if="panel === 'quit' && hasDrafts">尚未保存的更改会丢失。</p>
              <p v-else-if="panel === 'quit' && !locked">再次使用时，请重新打开文件传输台。</p>
            </template>
            <p v-if="error || connectionError || (panel === 'remove' && blocked)" class="hd-error" role="alert">{{ error || connectionError || blocked }}</p>
          </div>
          <div class="hd-actions">
            <button type="button" class="hd-button" :disabled="!!pending" data-initial-focus @click="open()">取消</button>
            <button type="button" class="hd-primary hd-stop" :disabled="busy || (panel === 'remove' && locked)" @click="confirmation.confirm()">{{ confirmation.action }}</button>
          </div>
        </HostDialog>
      </template>
      <section v-else class="hd-standby hd-pane" role="status">
        <HostIcon v-if="exited" name="power" :size="38" />
        <AppIcon v-else :name="connectionError ? 'wifi-off' : 'monitor'" :size="38" />
        <h2>{{ exited ? '程序已退出' : expired ? '需要重新打开控制中心' : connectionError ? '无法连接本机' : '正在连接本机…' }}</h2>
        <p v-if="exited">可以关闭这个页面了。</p>
        <p v-else-if="connectionError">{{ connectionError }}</p>
        <button v-if="connectionError && !expired" type="button" class="hd-button" @click="refresh">重新连接</button>
      </section>
    </div>
  </main>
</template>
