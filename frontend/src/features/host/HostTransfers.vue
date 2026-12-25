<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import AppIcon from '@/components/AppIcon.vue'
import { formatBytes } from '@/utils'
import HostDialog from './HostDialog.vue'
import { control, messageFor, type HostTransfer } from './control'

const props = defineProps<{ waitingForExit: boolean }>()
const emit = defineEmits<{ close: []; refresh: [] }>()
const items = ref<HostTransfer[]>()
const loadError = ref('')
const cancelError = ref('')
const confirming = ref('')
const cancelling = ref('')
const lifetime = new AbortController()
let timer: number | undefined
let refreshing = false

async function refresh() {
  if (refreshing || lifetime.signal.aborted) return
  window.clearTimeout(timer)
  refreshing = true
  try {
    const list = await control.transfers(lifetime.signal)
    items.value = list.items || []
    if (!items.value.some(item => item.id === confirming.value && item.cancellable)) confirming.value = ''
    loadError.value = ''
  } catch (reason) {
    loadError.value = messageFor(reason)
  } finally {
    refreshing = false
    if (!lifetime.signal.aborted) timer = window.setTimeout(refresh, 2000)
  }
}

async function cancel(id: string) {
  if (cancelling.value || loadError.value) return
  if (confirming.value !== id) {
    confirming.value = id
    return
  }
  cancelling.value = id
  cancelError.value = ''
  try {
    await control.cancel(id)
    confirming.value = ''
    if (!lifetime.signal.aborted && !props.waitingForExit) emit('refresh')
    await refresh()
  } catch (reason) {
    cancelError.value = messageFor(reason)
  } finally {
    cancelling.value = ''
  }
}

void refresh()
onBeforeUnmount(() => {
  lifetime.abort()
  window.clearTimeout(timer)
})
</script>

<template>
  <HostDialog title="正在传输" :pending="!!cancelling && !waitingForExit" @close="emit('close')">
    <p v-if="waitingForExit" class="hd-tip" role="status">传输结束后将退出。关闭列表不会中断传输。</p>
    <p v-if="loadError || cancelError" class="hd-error" role="alert">{{ loadError || cancelError }}</p>
    <p v-else-if="!items" class="hd-tip" role="status">正在读取传输列表…</p>
    <div v-else-if="!items.length" class="hd-empty" role="status">
      <AppIcon name="transmit" :size="28" />当前没有传输任务
    </div>
    <ul v-if="items?.length" class="hd-transfers">
      <li v-for="transfer in items" :key="transfer.id">
        <div class="hd-transfer-title">
          <strong>{{ transfer.fileName }}</strong>
          <span v-if="transfer.total > 0" aria-hidden="true">{{ Math.min(100, Math.floor(100 * transfer.bytes / transfer.total)) }}%</span>
        </div>
        <progress v-if="transfer.total > 0" :value="transfer.bytes" :max="transfer.total" :aria-label="`${transfer.fileName} 传输进度`" />
        <div class="hd-row">
          <small>{{ transfer.direction === 'upload' ? '上传' : '下载' }} · {{ formatBytes(transfer.bytes) }}<template v-if="transfer.total > 0"> / {{ formatBytes(transfer.total) }}</template></small>
          <div v-if="transfer.cancellable" class="hd-row">
            <button v-if="confirming === transfer.id" type="button" class="hd-inline" :disabled="!!cancelling" @click="confirming = ''">继续传输</button>
            <button type="button" class="hd-inline hd-cancel" :disabled="!!cancelling || !!loadError" @click="cancel(transfer.id)">
              {{ cancelling === transfer.id ? '正在取消…' : confirming === transfer.id ? '确认取消' : '取消传输' }}
            </button>
          </div>
        </div>
      </li>
    </ul>
  </HostDialog>
</template>
