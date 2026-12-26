<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import AppIcon from '@/components/AppIcon.vue'
import { formatBytes, formatDuration, formatSpeed } from '@/utils'
import HostDialog from './HostDialog.vue'
import { control, messageFor, type HostTransfer } from './control'

const props = defineProps<{ waitingForExit: boolean; stopping: boolean; stopStatus: string; error: string; pending: boolean }>()
const emit = defineEmits<{ close: []; refresh: []; interrupt: [] }>()
const items = ref<HostTransfer[]>()
const loadError = ref('')
const cancelError = ref('')
const confirming = ref('')
const cancelling = ref('')
const target = computed(() => items.value?.find(t => t.id === confirming.value && t.cancellable))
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
  <HostDialog title="传输" :pending="!!cancelling && !waitingForExit" @close="emit('close')">
    <div v-if="waitingForExit || stopping" class="hd-row hd-draining">
      <span data-testid="host-draining" role="status">{{ stopStatus }}</span>
      <button type="button" class="hd-inline hd-cancel" :disabled="pending" @click="emit('interrupt')">{{ waitingForExit ? '立即停止并退出' : '立即停止共享' }}</button>
    </div>
    <p v-if="loadError || cancelError || error" class="hd-error" role="alert">{{ loadError || cancelError || error }}</p>
    <p v-else-if="!items" class="hd-tip" role="status">正在读取传输列表…</p>
    <div v-else-if="!items.length" class="hd-empty" role="status" data-testid="host-transfers-empty">
      <AppIcon name="transmit" :size="28" />暂无传输任务
    </div>
    <ul v-if="items?.length" class="hd-transfers">
      <li v-for="(transfer, index) in items" :key="transfer.id" data-testid="host-transfer">
        <div class="hd-transfer-title">
          <strong :id="`hd-task-${index}`">{{ transfer.fileName }}</strong>
          <span v-if="transfer.total > 0 && !transfer.bestEffort" aria-hidden="true">{{ Math.min(100, Math.floor(100 * transfer.bytes / transfer.total)) }}%</span>
        </div>
        <progress :value="transfer.total > 0 && !transfer.bestEffort ? transfer.bytes : undefined" :max="transfer.total > 0 ? transfer.total : undefined" aria-label="传输进度" :aria-describedby="`hd-task-${index}`" />
        <div class="hd-row hd-transfer-meta">
          <small v-if="transfer.bestEffort">正在发送<template v-if="transfer.total > 0"> · 本次传输 {{ formatBytes(transfer.total) }}</template></small>
          <small v-else>{{ transfer.direction === 'upload' ? '接收' : '发送' }} · {{ formatBytes(transfer.bytes) }}<template v-if="transfer.total > 0"> / {{ formatBytes(transfer.total) }}</template>
            <template v-if="transfer.averageBps && transfer.averageBps > 0"><br />平均 {{ formatSpeed(transfer.averageBps) }}<template v-if="transfer.total > transfer.bytes"> · 预计还需 {{ formatDuration((transfer.total - transfer.bytes) / transfer.averageBps) }}</template></template>
          </small>
          <button v-if="transfer.cancellable" type="button" class="hd-inline hd-cancel" :aria-describedby="`hd-task-${index}`" :disabled="!!cancelling || !!loadError" @click="cancel(transfer.id)">取消此项传输</button>
        </div>
      </li>
    </ul>
    <HostDialog v-if="target" title="取消传输？" :pending="!!cancelling" @close="confirming = ''">
      <strong class="hd-path">{{ target.fileName }}</strong>
      <p>将尝试停止上传。未完成的文件需要重新上传。</p>
      <p v-if="cancelError || loadError" class="hd-error" role="alert">{{ cancelError || loadError }}</p>
      <div class="hd-actions">
        <button type="button" class="hd-button" data-initial-focus :disabled="!!cancelling" @click="confirming = ''; cancelError = ''">继续传输</button>
        <button type="button" class="hd-primary hd-stop" :disabled="!!cancelling || !!loadError" @click="cancel(target.id)">确认取消</button>
      </div>
    </HostDialog>
  </HostDialog>
</template>
