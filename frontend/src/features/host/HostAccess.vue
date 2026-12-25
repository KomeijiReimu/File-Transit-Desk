<script setup lang="ts">
import { computed } from 'vue'
import AppIcon from '@/components/AppIcon.vue'
import LiquidRing from '@/design-system/LiquidRing.vue'
import HostCode from './HostCode.vue'
import HostCopy from './HostCopy.vue'
import HostIcon from './HostIcon.vue'
import type { HostState } from './control'
import { interfaceName, isLoopback } from './sharing'

const props = defineProps<{
  state: HostState
  pending?: string
  disconnected: boolean
  addresses: string[]
  origin: string
}>()
defineEmits<{ start: []; stop: []; select: [origin: string]; transmit: [] }>()
const stopping = computed(() => props.state.stopping || ['quit', 'stop', 'stop-now'].includes(props.pending ?? ''))
const active = computed(() => props.state.running && !stopping.value && !props.disconnected)
const local = computed(() => isLoopback(props.origin))
const scan = computed(() => active.value && props.origin && !local.value)
const status = computed(() => {
  if (props.disconnected) return '连接中断'
  if (props.pending === 'quit') return '正在退出'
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
  if (!props.state.settings.autoHost && interfaceName(props.state.settings.host) === '仅本机') return '当前仅限本机访问。可在设置中更改网络。'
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
        <h3 v-else-if="stopping">{{ state.active ? '正在等待传输完成' : status }}</h3>
        <template v-else-if="active">
          <h3>{{ !origin ? '暂无可用地址' : local ? '仅本机可访问' : '同一网络下扫码连接' }}</h3>
          <div v-if="addresses.length > 1" class="hd-address-select">
            <HostIcon name="wifi" /><select aria-label="本机地址" :value="origin" @change="$emit('select', ($event.target as HTMLSelectElement).value)">
              <option v-for="addr in addresses" :key="addr" :value="addr">{{ addr }}</option>
            </select><AppIcon name="chevron-down" :size="16" />
          </div>
          <HostCopy v-if="origin" :url="origin" />
          <p v-else class="hd-tip">请检查本机的网络连接。</p>
          <a v-if="origin && state.settings.access === 'accounts' && state.settings.remoteAdmin" :href="origin" target="_blank" rel="noopener noreferrer" class="hd-inline">
            打开管理<HostIcon name="external" :size="15" />
          </a>
        </template>
        <template v-else>
          <h3>和附近的设备传文件</h3>
          <p class="hd-tip">{{ hint }}</p>
        </template>
      </div>
      <button v-if="state.stopping || pending === 'quit'" class="hd-button hd-main-action" type="button" @click="$emit('transmit')">查看传输</button>
      <button v-else class="hd-main-action" :class="state.running ? 'hd-button hd-cancel' : 'hd-primary'" type="button"
        :aria-disabled="!!pending || disconnected" @click="!pending && !disconnected && (state.running ? $emit('stop') : $emit('start'))">
        <HostIcon :name="state.running ? 'stop' : 'power'" :size="20" />{{ state.running ? '停止共享' : '开启共享' }}
      </button>
    </div>
  </section>
</template>
