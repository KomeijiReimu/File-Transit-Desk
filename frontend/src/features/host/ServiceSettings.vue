<script setup lang="ts">
import { computed, ref } from 'vue'
import HostDialog from './HostDialog.vue'
import type { HostState, SaveRequest, Settings, SystemInfo } from './control'
import { interfaceName, validAdminPassword } from './sharing'

const props = defineProps<{
  settings: Settings
  state: HostState
  system?: SystemInfo
  start: boolean
  pending?: string
  blocked: string
  error: string
  commit: (value: SaveRequest) => void
}>()
const emit = defineEmits<{ close: []; toggle: [key: 'autostart' | 'contextMenu'] }>()
const host = ref(props.settings.host)
const port = ref(props.settings.port || 17878)
const username = ref(props.settings.username || 'admin')
const password = ref('')
const guest = ref(props.state.guestEnabled)
const guestPassword = ref('')
const problem = ref('')
const server = props.settings.mode === 'server'
const options = computed(() => [...new Set(['127.0.0.1', ...props.state.interfaces, '0.0.0.0'])])

function submit() {
  if (props.pending || props.blocked) return
  const input: SaveRequest = { ...props.settings, host: host.value.trim(), port: port.value }
  if (server) {
    input.username = username.value.trim()
    if (!input.username || input.username.toLowerCase() === 'guest') {
      problem.value = '请输入管理员账号，不能使用 guest。'
      return
    }
    if (password.value || !props.state.adminConfigured) {
      if (!validAdminPassword(password.value) || password.value.toLowerCase() === input.username.toLowerCase()) {
        problem.value = '管理员密码需符合长度和字符要求，且不能与账号相同。'
        return
      }
      input.password = password.value
    }
    if (guest.value && (guestPassword.value || !props.state.guestEnabled)) {
      if (Array.from(guestPassword.value.trim()).length < 8) {
        problem.value = 'guest 密码至少需要 8 个字符。'
        return
      }
      input.guestPassword = guestPassword.value
    }
    if (!guest.value && props.state.guestEnabled) input.disableGuest = true
  }
  problem.value = ''
  props.commit(input)
}
</script>

<template>
  <HostDialog :title="server ? '长期服务设置' : '快速共享设置'" :pending="!!pending" @close="emit('close')">
    <form class="hd-form" @submit.prevent="submit" @input="problem = ''">
      <fieldset :disabled="!!pending || !!blocked">
        <div class="hd-network-fields">
          <label>监听 IP
            <input v-model="host" type="text" spellcheck="false" list="hd-ips" autocomplete="off" required />
            <datalist id="hd-ips">
              <option v-for="ip in options" :key="ip" :value="ip" :label="interfaceName(ip)" />
            </datalist>
          </label>
          <label>端口
            <input v-model.number="port" type="number" inputmode="numeric" min="1" max="65535" required />
          </label>
        </div>
        <template v-if="server">
          <label class="hd-divider">管理员账号
            <input v-model="username" autocomplete="username" spellcheck="false" required />
          </label>
          <label>管理员密码
            <input v-model="password" type="password" autocomplete="new-password" :data-initial-focus="!state.adminConfigured || undefined"
              :placeholder="state.adminConfigured ? '留空可保留原密码' : '设置管理员密码'" :required="!state.adminConfigured" />
            <small>至少 12 个字符，包含字母、数字、符号中的至少两类。</small>
          </label>
          <label class="hd-toggle hd-divider">
            <span>允许普通账号 guest 登录</span>
            <input v-model="guest" type="checkbox" role="switch" />
          </label>
          <label v-if="guest">guest 密码
            <input v-model="guestPassword" type="password" :required="!state.guestEnabled" autocomplete="new-password"
              :placeholder="state.guestEnabled ? '至少 8 个字符，留空可保留原密码' : '至少 8 个字符'" />
          </label>
        </template>
        <div v-if="system && (system.autostartSupported || system.contextMenuSupported)" class="hd-integration hd-divider">
          <small>以下选项立即生效</small>
          <label v-if="system.autostartSupported" class="hd-toggle">
            登录系统时打开控制中心
            <input type="checkbox" role="switch" :checked="system.autostart" @click.prevent="emit('toggle', 'autostart')" />
          </label>
          <label v-if="system.contextMenuSupported" class="hd-toggle">
            在文件右键菜单中显示「用文件传输台分享」
            <input type="checkbox" role="switch" :checked="system.contextMenu" @click.prevent="emit('toggle', 'contextMenu')" />
          </label>
        </div>
      </fieldset>
      <p v-if="blocked || problem || error" class="hd-error" role="alert">{{ blocked || problem || error }}</p>
      <div class="hd-actions">
        <button class="hd-button" type="button" :disabled="!!pending" @click="emit('close')">取消</button>
        <button class="hd-primary" type="submit" :disabled="!!pending || !!blocked">
          {{ pending === 'start' ? '正在启动…' : pending === 'save' ? '正在保存…' : start ? '保存并启动' : '保存设置' }}
        </button>
      </div>
    </form>
  </HostDialog>
</template>
