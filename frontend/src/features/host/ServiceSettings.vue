<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import AppIcon from '@/components/AppIcon.vue'
import HostDialog from './HostDialog.vue'
import HostIcon from './HostIcon.vue'
import type { Access, HostState, SaveRequest, Settings, StorageInfo, SystemInfo } from './control'
import { interfaceName, isLoopbackHost, permissionLabel, restartNotice, validPassword } from './sharing'

const props = defineProps<{
  settings: Settings; state: HostState; storage?: StorageInfo; system?: SystemInfo
  pending?: string; blocked: string; error: string
  initialAccess?: boolean
}>()
const emit = defineEmits<{
  close: []; toggle: [key: 'autostart' | 'contextMenu']; commit: [value: SaveRequest]
  access: [value: Access]; storage: []
}>()
const pages = [
  ['网络', 'wifi'], ['访问方式', 'lock'], ['上传限制', 'upload'], ['数据位置', 'disk'], ['系统', 'server'],
] as const
const page = ref<string>(props.initialAccess ? '访问方式' : '网络')
const methods = { open: '无需密码', password: '访问密码', accounts: '账号登录' } as const
const auto = ref(props.settings.autoHost)
const host = ref(props.settings.host)
const localOnly = computed(() => !auto.value && isLoopbackHost(host.value))
const port = ref(props.settings.port || 17878)
const total = ref(props.settings.uploadMaxMB)
const file = ref(props.settings.uploadMaxFileMB)
const username = ref(props.settings.username || 'admin')
const password = ref('')
const guest = ref(props.state.guestEnabled)
const guestPassword = ref('')
const accessPassword = ref('')
const problem = ref('')
const ips = computed(() => [...new Set([...(props.state.interfaces ?? []), '127.0.0.1', '0.0.0.0'])].filter(ip => ip && ip !== '::'))
const hasPassword = computed(() => props.state.settings.access === 'password')
const canUpload = computed(() => props.settings.resources.some(item => item.type === 'directory' && !item.disabled && item.allowUpload))
const policy = ref(policyFrom(props.settings))
// Opening the storage panel discards this form. Compare the editable values
// with the opening snapshot, not live polls or immediately applied OS options.
const initial = { ...props.settings, guestEnabled: props.state.guestEnabled }
const unsaved = computed(() => {
  if (props.settings.access !== initial.access || auto.value !== initial.autoHost
    || (!auto.value && host.value.trim() !== initial.host.trim()) || port.value !== (initial.port || 17878)
    || total.value !== initial.uploadMaxMB || file.value !== initial.uploadMaxFileMB) return true

  const draft = policy.value
  if (initial.access !== 'accounts') {
    return !!draft.visitorChat !== !!initial.visitorChat || (initial.access === 'password' && !!accessPassword.value)
  }
  return !!draft.registrationEnabled !== !!initial.registrationEnabled
    || !!draft.registrationApprovalRequired !== !!initial.registrationApprovalRequired
    || !!draft.remoteAdmin !== !!initial.remoteAdmin
    || (!!draft.remoteAdmin && (username.value.trim() !== (initial.username || 'admin').trim() || !!password.value))
    || (!!initial.totpConfigured && !!draft.totpEnabled !== !!initial.totpEnabled)
    || guest.value !== initial.guestEnabled || (guest.value && !!guestPassword.value)
})
const impact = computed(() => {
  const live = props.state.settings
  const restart = live.access === 'accounts' || live.access !== props.settings.access || accessPassword.value
    || live.autoHost !== auto.value || (!auto.value && live.host !== host.value.trim()) || live.port !== port.value
    || live.uploadMaxMB !== total.value || live.uploadMaxFileMB !== file.value
    || !!live.visitorChat !== !!policy.value.visitorChat
  return restart ? restartNotice(props.state) : ''
})
function policyFrom(settings: Settings) {
  return {
    registrationEnabled: settings.registrationEnabled,
    registrationApprovalRequired: settings.registrationApprovalRequired,
    remoteAdmin: settings.remoteAdmin,
    totpEnabled: settings.totpEnabled,
    visitorChat: settings.visitorChat,
  }
}
// Changing the access domain loads a different profile. Preserve network edits the
// user just made; otherwise show that profile's real network and upload limits.
watch(() => props.settings, (next, before) => {
  if (before.mode === next.mode) return
  if (auto.value === before.autoHost && host.value === before.host && port.value === before.port) {
    auto.value = next.autoHost
    host.value = next.host
    port.value = next.port
  }
  if (total.value === before.uploadMaxMB && file.value === before.uploadMaxFileMB) {
    total.value = next.uploadMaxMB
    file.value = next.uploadMaxFileMB
  }
  username.value = next.username || 'admin'
  guest.value = props.state.guestEnabled
  policy.value = policyFrom(next)
  password.value = guestPassword.value = accessPassword.value = ''
})
watch(() => props.settings.access, next => { if (next !== 'password') accessPassword.value = '' })
watch(() => policy.value.remoteAdmin, enabled => {
  if (enabled) return
  password.value = ''
  username.value = props.settings.username || 'admin'
})
watch(guest, enabled => { if (!enabled) guestPassword.value = '' })
function invalid(section: string, reason: string) { page.value = section; problem.value = reason }
function invalidPassword(label: string, value: string) {
  if (!value) return invalid('访问方式', `请输入${label}。`)
  if (!value.trim()) return invalid('访问方式', `${label}不能只包含空白字符。`)
  return invalid('访问方式', `${label}不能超过 1024 字节。`)
}
function chooseAccess(event: Event, access: Access) {
  // The browser checks a radio before the async profile switch can succeed.
  // Roll back all siblings now: a rejected request won't change the Vue props.
  const group = (event.target as HTMLInputElement).closest('[role="radiogroup"]')
  group?.querySelectorAll<HTMLInputElement>('input').forEach(input => { input.checked = input.value === props.settings.access })
  emit('access', access)
}
function submit() {
  if (props.pending || props.blocked) return
  if (!auto.value && (!host.value.trim() || host.value.trim() === '::')) return invalid('网络', '请选择或输入本机 IP 地址。')
  if (!Number.isInteger(port.value) || port.value < 1 || port.value > 65535) return invalid('网络', '端口须为 1 至 65535 之间的整数。')
  if (![file.value, total.value].every(v => Number.isInteger(v) && v >= 1) || file.value > total.value) {
    return invalid('上传限制', '上限至少为 1 MB，单个文件不能超过每次上传总量。')
  }
  const input: SaveRequest = { ...props.settings, host: host.value.trim(), port: port.value, autoHost: auto.value, uploadMaxMB: total.value, uploadMaxFileMB: file.value }
  if (input.access === 'accounts') {
    delete input.visitorChat
    input.registrationEnabled = policy.value.registrationEnabled
    input.registrationApprovalRequired = policy.value.registrationApprovalRequired
    input.remoteAdmin = policy.value.remoteAdmin
    if (input.totpConfigured) input.totpEnabled = policy.value.totpEnabled
    input.username = props.settings.username || 'admin'
    if (input.remoteAdmin) {
      input.username = username.value.trim()
      if (!input.username || input.username.toLowerCase() === 'guest' || new TextEncoder().encode(input.username).length > 128) return invalid('访问方式', '请输入管理员账号，不能使用 guest，且不能超过 128 字节。')
      if (!props.state.adminConfigured || password.value) {
        if (!validPassword(password.value)) return invalidPassword('管理员密码', password.value)
        input.password = password.value
      }
    }
    if (guest.value && (guestPassword.value || !props.state.guestEnabled)) {
      if (!validPassword(guestPassword.value)) return invalidPassword('访客密码', guestPassword.value)
      input.guestPassword = guestPassword.value
    }
    if (!guest.value && props.state.guestEnabled) input.disableGuest = true
  } else {
    input.visitorChat = policy.value.visitorChat
    if (input.access === 'password' && (!hasPassword.value || accessPassword.value)) {
      if (!validPassword(accessPassword.value)) return invalidPassword('访问密码', accessPassword.value)
      input.accessPassword = accessPassword.value
    }
  }
  problem.value = ''
  emit('commit', input)
}
</script>

<template>
  <HostDialog title="设置" class="hd-settings" :pending="!!pending" @close="emit('close')">
    <form class="hd-settings-layout" @submit.prevent="submit" @input="problem = ''">
      <nav aria-label="设置分类">
        <button v-for="[title, icon] in pages" :key="title" type="button" :aria-pressed="title === page" @click="page = title; problem = ''">
          <HostIcon :name="icon" />{{ title }}
        </button>
      </nav>
      <fieldset :disabled="!!pending || !!blocked" class="hd-settings-body" :key="page">
        <h3>{{ page }}</h3>
        <template v-if="page === '网络'">
          <label class="hd-toggle">自动选择网络<input v-model="auto" class="ft-switch" type="checkbox" role="switch" /></label>
          <p v-if="auto" class="hd-tip">自动使用可用的局域网地址。</p>
          <template v-else>
            <label>本机 IP 地址<input v-model="host" type="text" autocomplete="off" spellcheck="false" required /></label>
            <div class="hd-ips" role="group" aria-label="本机网络地址">
              <button v-for="ip in ips" :key="ip" type="button" :aria-pressed="host === ip" @click="host = ip; problem = ''">
                <AppIcon v-if="interfaceName(ip) === '仅本机'" name="monitor" :size="17" /><HostIcon v-else name="wifi" :size="17" />
                <span>{{ ip }}<small v-if="interfaceName(ip) !== ip">{{ interfaceName(ip) }}</small></span>
                <HostIcon v-if="host === ip" name="check" :size="16" />
              </button>
            </div>
          </template>
          <label>端口<input v-model.number="port" type="number" inputmode="numeric" min="1" max="65535" required /></label>
        </template>
        <template v-else-if="page === '访问方式'">
          <div class="hd-segments" role="radiogroup" aria-label="访问方式">
            <label v-for="(name, access) in methods" :key="access">
              <input type="radio" name="access" :value="access" :checked="settings.access === access" @change="chooseAccess($event, access)" />{{ name }}
            </label>
          </div>
          <section v-if="settings.mode !== state.settings.mode" class="hd-profile" aria-label="即将使用的共享列表">
            <strong>{{ settings.resources.length ? '保存后将改用以下共享内容' : '这个访问方式下还没有共享内容' }}</strong>
            <ul>
              <li v-for="entry in settings.resources" :key="entry.id"><span>{{ entry.name }}</span>
                <small>{{ entry.disabled ? '已暂停' : permissionLabel(entry) }}</small>
              </li>
            </ul>
          </section>
          <p v-if="settings.access === 'open'" class="hd-tip">{{ state.running ? '保存后' : '保存并开启共享后' }}，{{ localOnly ? '仅本机可访问，无需密码。' : '访客无需密码即可访问。' }}</p>
          <label v-else-if="settings.access === 'password'">访问密码
            <input v-model="accessPassword" type="password" autocomplete="new-password" :placeholder="hasPassword ? '留空保留原密码' : '输入访问密码'" :aria-required="!hasPassword" />
          </label>
          <template v-else>
            <div class="hd-account-group">
              <label class="hd-toggle">允许访客访问<input v-model="guest" type="checkbox" class="ft-switch" role="switch" /></label>
              <div v-if="guest" class="hd-account-fields">
                <small id="hd-guest-account">访客登录时，用户名为 <strong>guest</strong>。</small>
                <label>访客密码<input v-model="guestPassword" type="password" aria-describedby="hd-guest-account" autocomplete="new-password" :placeholder="state.guestEnabled ? '留空保留原密码' : '设置访客密码'" :aria-required="!state.guestEnabled" /></label>
              </div>
              <label class="hd-toggle">允许注册<input v-model="policy.registrationEnabled" type="checkbox" class="ft-switch" role="switch" /></label>
              <label v-if="policy.registrationEnabled" class="hd-toggle">新账号需要审批<input v-model="policy.registrationApprovalRequired" type="checkbox" class="ft-switch" role="switch" /></label>
              <small v-if="!guest && !policy.registrationEnabled">保存后，可在「账号」中添加用户。</small>
            </div>
            <div class="hd-account-group">
              <label class="hd-toggle">允许浏览器登录管理员账号<input v-model="policy.remoteAdmin" type="checkbox" class="ft-switch" role="switch" /></label>
              <div v-if="policy.remoteAdmin" class="hd-account-fields">
                <label>管理员账号<input v-model="username" autocomplete="username" spellcheck="false" required /></label>
                <label>管理员密码<input v-model="password" type="password" autocomplete="new-password" :placeholder="state.adminConfigured ? '留空保留原密码' : '设置管理员密码'" :aria-required="!state.adminConfigured" /></label>
              </div>
              <label v-if="settings.totpConfigured" class="hd-toggle">允许使用动态验证码<input v-model="policy.totpEnabled" type="checkbox" class="ft-switch" role="switch" /></label>
            </div>
          </template>
          <div v-if="settings.access !== 'accounts'">
            <p class="hd-tip">{{ canUpload ? '访客只能向允许上传的文件夹发送文件。' : '访客暂时无法上传。请添加或启用共享文件夹，并勾选「允许上传」。' }}</p>
            <label class="hd-toggle">允许访客发送消息<input v-model="policy.visitorChat" type="checkbox" class="ft-switch" role="switch" /></label>
            <small v-if="policy.visitorChat">本次共享的所有访客都能看到消息。停止或重启共享后，消息会清空。</small>
          </div>
        </template>
        <template v-else-if="page === '上传限制'">
          <label>每次上传总量（MB）<input v-model.number="total" type="number" inputmode="numeric" min="1" required /></label>
          <label>单个文件大小（MB）<input v-model.number="file" type="number" inputmode="numeric" min="1" :max="total" required /></label>
        </template>
        <template v-else-if="page === '数据位置'">
          <p class="hd-path">{{ storage?.root }}</p>
          <p v-if="storage?.fixed" class="hd-tip">数据位置已由启动参数指定。</p>
          <template v-else>
            <p v-if="state.running || unsaved" id="hd-migration-hint" class="hd-tip">
              {{ state.running ? '请先停止共享，再迁移数据。' : '请先保存或取消修改，再迁移数据。' }}
            </p>
            <button class="hd-button" type="button" :disabled="state.running || unsaved"
              :aria-describedby="state.running || unsaved ? 'hd-migration-hint' : undefined" @click="emit('storage')">迁移数据</button>
          </template>
        </template>
        <template v-else>
          <p v-if="!system?.autostartSupported && !system?.contextMenuSupported" class="hd-tip">当前系统没有可用的集成选项。</p>
          <p v-else class="hd-tip">以下更改立即生效。</p>
          <label v-if="system?.autostartSupported" class="hd-toggle">登录系统时打开文件传输台
            <input class="ft-switch" type="checkbox" role="switch" :checked="system.autostart" @click.prevent="emit('toggle', 'autostart')" />
          </label>
          <label v-if="system?.contextMenuSupported" class="hd-toggle">在文件右键菜单中显示「用文件传输台分享」
            <input class="ft-switch" type="checkbox" role="switch" :checked="system.contextMenu" @click.prevent="emit('toggle', 'contextMenu')" />
          </label>
          <small v-if="system?.version">文件传输台 {{ system.version }}</small>
        </template>
      </fieldset>
      <div class="hd-settings-foot">
        <p v-if="blocked || problem || error" class="hd-error" role="alert">{{ blocked || problem || error }}</p>
        <small v-if="impact && !blocked" class="hd-restart-note" role="status">{{ impact }}</small>
        <div class="hd-actions">
          <button class="hd-button" type="button" :disabled="!!pending" @click="emit('close')">取消</button>
          <button class="hd-primary" type="submit" :disabled="!!pending || !!blocked">{{ pending === 'save' ? '正在保存…' : '保存设置' }}</button>
        </div>
      </div>
    </form>
  </HostDialog>
</template>
