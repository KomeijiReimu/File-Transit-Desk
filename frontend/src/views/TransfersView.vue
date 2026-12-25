<script setup lang="ts">
import AppIcon from '@/components/AppIcon.vue'
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { ApiError, api } from '@/api'
import ConfirmDialog from '@/components/ConfirmDialog.vue'
import EmptyState from '@/components/EmptyState.vue'
import StateBlock from '@/components/StateBlock.vue'
import type { TransferRecord } from '@/types'
import { useGsapEntrance } from '@/useGsapEntrance'
import { formatBytes, formatDate, formatDuration, formatSpeed } from '@/utils'

const pageRef = ref<HTMLElement | null>(null)
const loading = ref(true)
const error = ref('')
const transfers = ref<TransferRecord[]>([])
const canceling = ref('')
const pendingCancel = ref<TransferRecord | null>(null)
const cancelError = ref('')
const lastSuccessfulAt = ref<Date | null>(null)
const dataStale = ref(false)
let refreshTimer: number | undefined
let loadPromise: Promise<void> | null = null
let mounted = false

const REFRESH_INTERVAL_MS = 2000

useGsapEntrance(pageRef)

const uploads = computed(() => transfers.value.filter((item) => item.type === 'upload' && item.status !== 'completed'))
const downloads = computed(() => transfers.value.filter((item) => item.type === 'download' && item.status !== 'completed'))
const refreshStatus = computed(() => {
  if (!lastSuccessfulAt.value) return '尚未成功更新'
  return `最后更新：${lastSuccessfulAt.value.toLocaleTimeString('zh-CN', { hour12: false })}`
})
const cancelDialogMessage = computed(() => pendingCancel.value?.type === 'upload'
  ? '取消后，上传会立即中断，发起方需要重新上传未完成的文件。'
  : '取消后，下载会立即中断，接收方可能需要重新开始下载。')

function progressOf(item: TransferRecord) {
  if (item.bestEffort || item.totalBytes === undefined || item.totalBytes <= 0 || item.transferredBytes === undefined) return undefined
  return Math.min(100, Math.round((item.transferredBytes / item.totalBytes) * 100))
}

function progressLabel(item: TransferRecord) {
  if (progressOf(item) === undefined) return '进度不可用'
  return `${formatBytes(item.transferredBytes)} / ${formatBytes(item.totalBytes)}`
}

function fileTitle(item: TransferRecord) {
  if (item.fileName) return item.fileName
  const cleanPath = (item.path || '').split('/').filter(Boolean)
  return cleanPath[cleanPath.length - 1] || item.path || '未命名传输任务'
}

function resourcePath(item: TransferRecord) {
  return item.path || '/'
}

function resourceTitle(item: TransferRecord) {
  return `${item.dirId || '未指定资源'} · ${resourcePath(item)}`
}

function transferKind(item: TransferRecord) {
  return item.type === 'upload' ? '上传' : '下载'
}

function statusLabel(item: TransferRecord) {
  if (item.status === 'canceling') return '正在取消'
  if (item.status === 'completed') return '刚完成'
  if (item.type === 'upload') return '上传中'
  if (item.bestEffort) return '下载中'
  return '下载中'
}

function speedOf(item: TransferRecord) {
  if (item.bestEffort || item.transferredBytes === undefined) return '暂不可用'
  const speed = item.currentSpeedBps ?? item.averageSpeedBps
  return speed === undefined ? '暂不可用' : formatSpeed(speed)
}

function sourceOf(item: TransferRecord) {
  return item.clientIP || '未知 IP'
}

function elapsedOf(item: TransferRecord) {
  if (!item.startedAt) return '—'
  return formatDuration((Date.now() - new Date(item.startedAt).getTime()) / 1000)
}

function clearRefreshTimer() {
  if (refreshTimer !== undefined) {
    window.clearTimeout(refreshTimer)
    refreshTimer = undefined
  }
}

function scheduleRefresh() {
  clearRefreshTimer()
  if (!mounted || document.visibilityState !== 'visible') return
  refreshTimer = window.setTimeout(() => {
    refreshTimer = undefined
    void load(true)
  }, REFRESH_INTERVAL_MS)
}

function load(silent = false) {
  if (loadPromise) return loadPromise
  if (!silent) loading.value = true
  error.value = ''
  clearRefreshTimer()
  loadPromise = (async () => {
    try {
      const result = await api.activeTransfers()
      transfers.value = result.transfers || []
      lastSuccessfulAt.value = new Date()
      dataStale.value = false
    } catch (err) {
      error.value = err instanceof ApiError ? err.message : '传输状态加载失败。'
      dataStale.value = lastSuccessfulAt.value !== null
    } finally {
      loading.value = false
      loadPromise = null
      scheduleRefresh()
    }
  })()
  return loadPromise
}

function handleVisibilityChange() {
  if (document.visibilityState === 'visible') void load(true)
  else clearRefreshTimer()
}

function requestCancel(item: TransferRecord) {
  if (!item.cancelable || canceling.value) return
  cancelError.value = ''
  pendingCancel.value = item
}

async function confirmCancelTransfer() {
  const item = pendingCancel.value
  if (!item) return
  if (!item.cancelable || canceling.value) return
  canceling.value = item.id
  error.value = ''
  try {
    await api.cancelTransfer(item.id)
    pendingCancel.value = null
    await load(true)
  } catch (err) {
    cancelError.value = err instanceof ApiError ? err.message : '取消传输失败。'
  } finally {
    canceling.value = ''
  }
}

onMounted(() => {
  mounted = true
  document.addEventListener('visibilitychange', handleVisibilityChange)
  void load()
})

onUnmounted(() => {
  mounted = false
  clearRefreshTimer()
  document.removeEventListener('visibilitychange', handleVisibilityChange)
})
</script>

<template>
  <section ref="pageRef" class="page-stack transfers-page">
    <header class="page-header split">
      <h1>全站传输</h1>
      <button class="ghost-btn" type="button" :disabled="loading" @click="load()"><AppIcon name="refresh" :size="17" />刷新</button>
    </header>

    <StateBlock :loading="loading && !lastSuccessfulAt" :error="!lastSuccessfulAt ? error : ''" retry-label="重试" @retry="load()" />
    <div v-if="dataStale" class="alert info stale-alert" role="status">
      <span>刷新失败，当前显示的是 {{ lastSuccessfulAt?.toLocaleTimeString('zh-CN', { hour12: false }) }} 获取的数据。</span>
      <button class="ghost-btn" type="button" :disabled="loading" @click="load()">立即重试</button>
    </div>

    <div v-if="!loading && (lastSuccessfulAt || !error)" class="panel table-panel transfer-panel" data-motion>
      <div class="panel-head">
        <h2 class="visually-hidden">传输任务</h2>
        <div class="transfer-overview" aria-label="活跃传输数量">
          <span><strong>{{ uploads.length }}</strong>项上传</span>
          <span><strong>{{ downloads.length }}</strong>项下载</span>
        </div>
        <span v-if="!dataStale" class="pill muted">{{ refreshStatus }}</span>
      </div>
      <div v-if="transfers.length" class="transfer-list">
        <article v-for="(item, index) in transfers" :key="item.id" class="transfer-card" :data-kind="item.type === 'upload' ? 'upload' : 'download'">
          <div class="transfer-card-main">
            <header class="transfer-card-head">
              <div :id="`transfer-target-${index}`" class="transfer-title-block">
                <div class="transfer-title-row">
                  <span class="pill"><AppIcon :name="item.type === 'upload' ? 'upload' : 'download'" :size="16" />{{ transferKind(item) }}</span>
                  <span class="transfer-status">{{ statusLabel(item) }}</span>
                </div>
                <h3 :title="fileTitle(item)">{{ fileTitle(item) }}</h3>
              </div>
              <button v-if="item.cancelable" class="mini-btn danger transfer-cancel" type="button" :aria-describedby="`transfer-target-${index}`" :disabled="Boolean(canceling)" @click="requestCancel(item)">
                {{ canceling === item.id ? '取消中…' : '取消传输' }}
              </button>
              <span v-else class="transfer-passive-status">无法在此取消</span>
            </header>

            <div class="transfer-path" :title="resourceTitle(item)">
              <span>{{ item.dirId || '未指定资源' }}</span>
              <strong>{{ resourcePath(item) }}</strong>
            </div>

            <div class="transfer-progress-zone">
              <div class="transfer-progress-head">
                <strong>{{ progressOf(item) !== undefined ? `${progressOf(item)}%` : '进度不可用' }}</strong>
                <small v-if="progressOf(item) !== undefined">{{ progressLabel(item) }}</small>
              </div>
              <div
                v-if="progressOf(item) !== undefined"
                class="upload-progress transfer-progress"
                role="progressbar"
                :aria-valuenow="progressOf(item)"
                aria-valuemin="0"
                aria-valuemax="100"
                :aria-label="`${fileTitle(item)} 传输进度 ${progressOf(item)}%`"
              >
                <span :style="{ width: `${progressOf(item)}%` }" />
              </div>
              <div v-else class="upload-progress transfer-progress indeterminate" role="progressbar" :aria-label="`${fileTitle(item)}：进度不可用`">
                <span />
              </div>
            </div>
          </div>

          <div class="transfer-metrics" aria-label="传输指标">
            <div>
              <span>速度</span>
              <strong>{{ speedOf(item) }}</strong>
            </div>
            <div>
              <span>已用</span>
              <strong>{{ elapsedOf(item) }}</strong>
            </div>
            <div>
              <span>来源 IP</span>
              <strong>{{ sourceOf(item) }}</strong>
              <details v-if="item.source" class="transfer-source"><summary>连接信息</summary><code>{{ item.source }}</code></details>
            </div>
            <div>
              <span>开始时间</span>
              <strong>{{ formatDate(item.startedAt) }}</strong>
            </div>
          </div>
        </article>
      </div>
      <EmptyState v-else title="当前没有传输任务" />
    </div>

    <ConfirmDialog
      :open="Boolean(pendingCancel)"
      title="取消这项传输？"
      :message="cancelDialogMessage"
      :detail="pendingCancel ? `${transferKind(pendingCancel)} · ${fileTitle(pendingCancel)} · ${resourceTitle(pendingCancel)}` : ''"
      :error="cancelError"
      confirm-label="确认取消"
      cancel-label="继续传输"
      :danger="true"
      :loading="Boolean(canceling)"
      @cancel="pendingCancel = null"
      @confirm="confirmCancelTransfer"
    />
  </section>
</template>
