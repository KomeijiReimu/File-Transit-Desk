<script setup lang="ts">
import { computed } from 'vue'
import AppIcon from '@/components/AppIcon.vue'
import LiquidRing from '@/design-system/LiquidRing.vue'
import HostCode from './HostCode.vue'
import HostCopy from './HostCopy.vue'
import HostIcon from './HostIcon.vue'
import type { HostState } from './control'
import { isLoopback, isLoopbackHost } from './sharing'

const props = defineProps<{
  state: HostState
  pending?: string
  stopStatus: string
  disconnected: boolean
  addresses: string[]
  origin: string
}>()
defineEmits<{ start: []; stop: []; select: [origin: string]; transmit: []; network: [] }>()
const exiting = computed(() => props.state.exiting || props.pending === 'quit')
const stopping = computed(() => props.state.stopping || exiting.value || props.pending === 'stop' || props.pending === 'stop-now')
const active = computed(() => props.state.running && !stopping.value && !props.disconnected)
const local = computed(() => active.value ? isLoopback(props.origin) : !props.state.settings.autoHost && isLoopbackHost(props.state.settings.host))
const noAddress = computed(() => active.value ? !props.origin : !props.state.interfaces?.some(ip => ip && !isLoopbackHost(ip)))
const scan = computed(() => active.value && !noAddress.value && !local.value)
const canManage = computed(() => active.value && props.origin && props.state.settings.access === 'accounts' && props.state.settings.remoteAdmin)
const showNetwork = computed(() => !props.disconnected && !stopping.value && (local.value || noAddress.value))
const status = computed(() => {
  if (props.disconnected) return '连接中断'
  if (exiting.value) return '正在退出'
  if (stopping.value) return '正在停止'
  if (props.pending === 'start') return '正在开启'
  return active.value ? '已开启' : '未开启'
})
const intent = computed(() => {
  const targets = props.state.settings.resources.filter(r => !r.disabled)
  const upload = targets.some(r => r.allowUpload)
  const download = targets.some(r => r.allowDownload)
  if (upload && download) return '收发文件'
  if (upload) return '向这台设备发送文件'
  if (download) return '下载共享文件'
  return '连接这台设备'
})
const hint = computed(() => {
  if (local.value) return '要让其他设备连接，请选择局域网地址。'
  if (noAddress.value) return '请检查本机的网络连接。'
  if (props.state.settings.access === 'accounts') return '开启后，其他设备可登录账号访问共享内容。'
  if (props.state.settings.access === 'password') return '开启后，其他设备需输入访问密码。'
  return `开启后，同一网络中的设备无需密码即可${intent.value}。`
})
</script>

<template>
  <section class="hd-access hd-pane ft-glass" aria-labelledby="hd-access-title">
    <header class="hd-row">
      <h2 id="hd-access-title">局域网共享</h2>
      <span class="hd-status" :class="{ 'is-active': active }" role="status"><i />{{ status }}</span>
    </header>
    <div class="hd-showcase">
      <LiquidRing :active="!!scan" />
      <HostCode v-if="scan" :url="origin" alt="局域网共享二维码" />
    </div>
    <div class="hd-controls">
      <div :key="status" class="hd-caption">
        <h3 v-if="disconnected">正在重新连接本机</h3>
        <h3 v-else-if="stopping">{{ state.running || state.stopping ? stopStatus : status }}</h3>
        <template v-else-if="active">
          <h3>{{ !origin ? '暂无可用地址' : local ? '仅本机可访问' : '同一网络下扫码连接' }}</h3>
          <div v-if="addresses.length > 1" class="hd-address-select">
            <HostIcon name="wifi" /><select aria-label="本机地址" :value="origin" @change="$emit('select', ($event.target as HTMLSelectElement).value)">
              <option v-for="addr in addresses" :key="addr" :value="addr">{{ addr }}</option>
            </select><AppIcon name="chevron-down" :size="16" />
          </div>
          <HostCopy v-if="origin" :url="origin" />
          <p v-else class="hd-tip">请检查本机的网络连接。</p>
          <p v-if="local" class="hd-tip">{{ hint }}</p>
        </template>
        <template v-else>
          <h3>{{ local ? '开启后仅本机可访问' : noAddress ? '暂无可用地址' : '和附近的设备传文件' }}</h3>
          <p class="hd-tip">{{ hint }}</p>
        </template>
        <div v-if="showNetwork || canManage" class="hd-connection-actions">
          <button v-if="showNetwork" type="button" class="hd-inline" :disabled="!!pending" @click="$emit('network')">
            <HostIcon name="wifi" :size="16" />网络设置
          </button>
          <a v-if="canManage" :href="origin" target="_blank" rel="noopener noreferrer" class="hd-inline">
            打开管理<HostIcon name="external" :size="15" />
          </a>
        </div>
      </div>
      <button v-if="state.stopping || exiting" class="hd-button hd-main-action" type="button" @click="$emit('transmit')">查看传输</button>
      <button v-else class="hd-main-action" :class="state.running ? 'hd-button hd-cancel' : 'hd-primary'" type="button"
        :aria-disabled="!!pending || disconnected" @click="!pending && !disconnected && (state.running ? $emit('stop') : $emit('start'))">
        <HostIcon :name="state.running ? 'stop' : 'power'" :size="20" />{{ state.running ? '停止共享' : '开启共享' }}
      </button>
    </div>
  </section>
</template>
