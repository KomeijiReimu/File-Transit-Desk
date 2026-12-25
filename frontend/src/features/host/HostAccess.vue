<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { toDataURL } from 'qrcode'
import AppIcon from '@/components/AppIcon.vue'
import HostIcon from './HostIcon.vue'
import HostOrbit from './HostOrbit.vue'
import type { HostState, Resource, Settings } from './control'
import { boundOrigin, interfaceName, isLoopback, localOrigin, shareKind } from './sharing'

const props = defineProps<{
  state: HostState
  settings: Settings
  item?: Resource
  sharePath: string
  pending?: string
  disconnected: boolean
}>()
defineEmits<{ generate: []; host: [value: string] }>()

const quick = computed(() => props.settings.mode === 'quick')
const kind = computed(() => shareKind(props.item))
const upload = computed(() => kind.value === 'upload')
const quitting = computed(() => props.pending === 'quit')
const active = computed(() => props.state.running && !props.state.stopping && !props.disconnected && props.pending !== 'stop' && !quitting.value)
const addresses = computed(() => [...new Set(props.state.addresses.map(localOrigin).filter(Boolean))])
const preference = ref('')
const bound = computed(() => boundOrigin(props.settings, addresses.value))
const origin = computed(() => bound.value || (addresses.value.includes(preference.value) ? preference.value : ''))
const localIPs = computed(() => props.state.interfaces.filter(ip => ip !== '::1' && !ip.startsWith('127.')))
watch([active, addresses], () => {
  if (!active.value || !addresses.value.includes(preference.value)) preference.value = ''
})
const localOnly = computed(() => active.value ? isLoopback(origin.value) : interfaceName(props.settings.host) === '仅本机')
const localRunning = computed(() => active.value && localOnly.value)
const url = computed(() => {
  if (!active.value || !origin.value) return ''
  if (!quick.value) return origin.value
  return props.sharePath ? origin.value + props.sharePath : ''
})
const qrUrl = computed(() => localOnly.value ? '' : url.value)
const image = ref('')
const qrError = ref(false)
const copied = ref(false)
const manual = ref(false)
const copyField = ref<HTMLInputElement>()
let copyTimer: number | undefined

watch(qrUrl, async (value, _, onCleanup) => {
  image.value = ''
  qrError.value = false
  if (!value) return
  let cancelled = false
  onCleanup(() => { cancelled = true })
  try {
    const data = await toDataURL(value, {
      width: 768, margin: 4, errorCorrectionLevel: 'M', color: { dark: '#101831', light: '#ffffff' },
    })
    if (!cancelled) image.value = data
  } catch {
    if (!cancelled) qrError.value = true
  }
}, { immediate: true })

watch(url, () => {
  copied.value = false
  manual.value = false
})

async function copyLink() {
  const value = url.value
  if (!value) return
  try {
    await navigator.clipboard.writeText(value)
    if (url.value !== value) return
    copied.value = true
    window.clearTimeout(copyTimer)
    copyTimer = window.setTimeout(() => { copied.value = false }, 2200)
  } catch {
    if (url.value !== value) return
    manual.value = true
    await nextTick()
    copyField.value?.select()
  }
}
onBeforeUnmount(() => window.clearTimeout(copyTimer))

const status = computed(() => {
  if (quitting.value) return '正在退出'
  if (props.disconnected) return '连接中断'
  if (props.state.stopping || props.pending === 'stop') return '正在停止'
  if (props.pending === 'start') return '正在启动'
  return active.value ? '运行中' : '未启动'
})

const title = computed(() => {
  if (quitting.value) return props.state.running || props.state.stopping ? '传输结束后将退出' : '正在退出文件传输台'
  if (props.disconnected) return '正在重新连接本机'
  if (props.state.stopping || props.pending === 'stop') return '正在停止共享'
  if (active.value && !origin.value) return addresses.value.length ? '选择本机地址' : '暂无可用地址'
  if (localRunning.value) {
    if (!quick.value) return '本机服务已启动'
    if (!kind.value) return '请选择可分享的内容'
    if (!props.sharePath) return props.item?.name || '请选择共享内容'
    return upload.value ? '收件链接已生成' : '下载链接已生成'
  }
  if (localOnly.value) return '仅本机可访问'
  if (!active.value) return quick.value ? props.item?.name || '先添加文件或收件目录' : '通过账号访问共享内容'
  if (!quick.value) return '扫码登录文件传输台'
  if (!props.item) return '请选择共享内容'
  if (!kind.value) return '这项内容无法分享'
  if (!props.sharePath) return props.item.name
  return `${upload.value ? '扫码上传至' : '扫码下载'}「${props.item.name}」`
})

const hint = computed(() => {
  if (quitting.value) return props.state.running || props.state.stopping ? '可在「查看传输」中查看进度或取消传输。' : ''
  if (props.disconnected || props.state.stopping || props.pending === 'stop') return ''
  if (active.value && !origin.value) return addresses.value.length ? '请选择其他设备能访问的地址。' : '请检查本机的网络连接。'
  if (localOnly.value) return active.value
    ? '如需其他设备扫码，请先停止服务，改用局域网 IP 后再启动。'
    : localIPs.value.length ? '如需其他设备扫码，请选择与它们在同一网络的 IP。' : '未检测到局域网地址，请检查本机的网络连接。'
  if (qrError.value) return '二维码生成失败，请复制链接。'
  if (!active.value) {
    if (!quick.value) return '启动后，同一网络下的设备可扫码登录。'
    if (!kind.value) return ''
    if (props.settings.host === '0.0.0.0') return '启动后，选择其他设备能访问的本机地址，再生成临时链接。'
    return upload.value ? '启动后，其他设备可扫码上传到这个目录。' : '启动后，其他设备可扫码下载这个文件。'
  }
  if (!quick.value) return props.state.guestEnabled ? '使用管理员账号或 guest 登录。' : '同一网络下的设备可使用账号登录。'
  if (!kind.value) return '请选择可下载的文件或允许上传的目录。'
  return upload.value ? '访客只能上传，无法查看目录中的文件。' : '拿到链接的人可以下载这个文件。'
})
</script>

<template>
  <section class="hd-access hd-pane" :class="{ 'is-local': localRunning }" aria-labelledby="hd-access-title">
    <header class="hd-row">
      <h2 id="hd-access-title">
        <template v-if="localRunning"><AppIcon name="monitor" :size="22" />仅本机可访问</template>
        <template v-else><HostIcon name="scan" :size="22" />扫码连接</template>
      </h2>
      <span class="hd-status" :class="{ 'is-active': active }" role="status"><i />{{ status }}</span>
    </header>
    <div class="hd-showcase">
      <div v-if="qrUrl && !qrError" class="hd-code">
        <img v-if="image" :src="image" :alt="quick ? (upload ? '临时收件二维码' : '临时下载二维码') : '服务登录二维码'" />
        <span v-else role="status">正在生成二维码…</span>
      </div>
      <div v-else-if="localRunning" class="hd-device" aria-hidden="true">
        <div class="hd-screen">
          <AppIcon :name="!quick ? 'shield-check' : sharePath ? 'link' : upload ? 'inbox' : 'download'" :size="44" />
          <span v-if="url"><HostIcon name="check" :size="24" /></span>
        </div>
      </div>
      <HostOrbit v-else />
      <div class="hd-caption" aria-live="polite">
        <h3 :title="title">{{ title }}</h3>
        <div v-if="localRunning && quick && sharePath && item" class="hd-link-target">
          <AppIcon :name="upload ? 'folder' : 'file'" :size="17" />
          <span :title="item.name">{{ item.name }}</span>
        </div>
        <p v-if="hint">{{ hint }}</p>
      </div>
      <select v-if="!active && !quitting && !state.stopping && localOnly && localIPs.length" class="hd-lan-pick" aria-label="选择局域网 IP"
        :disabled="!!pending || disconnected" value="" @change="$emit('host', ($event.target as HTMLSelectElement).value)">
        <option value="" disabled>选择局域网 IP</option>
        <option v-for="ip in localIPs" :key="ip" :value="ip">{{ ip }}</option>
      </select>
      <button v-if="active && origin && quick && kind && !sharePath" class="hd-primary hd-make-link" type="button" :disabled="!!pending" @click="$emit('generate')">
        <AppIcon name="link" :size="19" />{{ pending === 'link' ? '正在生成…' : upload ? '生成收件链接' : '生成下载链接' }}
      </button>
    </div>
    <div v-if="active && addresses.length" class="hd-access-tools">
      <div class="hd-address">
        <AppIcon v-if="localRunning" name="monitor" :size="19" />
        <HostIcon v-else name="wifi" :size="19" />
        <select v-if="!bound" :value="origin" aria-label="本机地址" @change="preference = ($event.target as HTMLSelectElement).value">
          <option value="" disabled>请选择本机地址</option>
          <option v-for="addr in addresses" :key="addr" :value="addr">{{ addr }}</option>
        </select>
        <span v-else :title="origin">{{ origin }}</span>
      </div>
      <div v-if="url" class="hd-url-actions">
        <button :class="localRunning && quick ? 'hd-primary' : 'hd-button'" type="button" aria-live="polite" @click="copyLink">
          <HostIcon :name="copied ? 'check' : 'copy'" :size="16" />{{ copied ? '已复制' : quick ? '复制链接' : '复制地址' }}
        </button>
        <button v-if="quick" class="hd-icon-button" type="button" aria-label="重新生成临时链接" title="重新生成临时链接" :disabled="!!pending" @click="$emit('generate')">
          <AppIcon name="refresh" :size="17" />
        </button>
        <a v-else class="hd-button" :href="url" target="_blank" rel="noopener noreferrer">打开管理<HostIcon name="external" :size="15" /></a>
      </div>
      <label v-if="manual && url" class="hd-manual">请手动复制链接
        <input ref="copyField" :value="url" readonly @focus="copyField?.select()" />
      </label>
    </div>
  </section>
</template>
