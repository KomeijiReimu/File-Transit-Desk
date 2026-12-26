<script setup lang="ts">
import { computed, ref, shallowRef, watch, watchEffect } from 'vue'
import { RouterLink, useRoute } from 'vue-router'
import AppIcon from '@/components/AppIcon.vue'
import { useUploadCancelButton } from '@/composables/useUploadCancelButton'
import { isRetryableUpload } from '@/composables/useUploadQueue'
import { useSessionTransfers } from '@/services/transferSession'
import { formatBytes, formatSpeed } from '@/utils'

const route = useRoute()
const {
  queue, busy, uploading, currentUpload, overallProgress, finishedCount,
  failedCount, unknownCount, outcomeSummary, stoppedNote, currentSpeed, cancel, retry, recheck,
} = useSessionTransfers()

const dismissed = shallowRef<Set<string>>()
const active = computed(() => busy.value || uploading.value)
const visible = computed(() => route.name !== 'upload' && !route.meta?.public && queue.value.length > 0 && !dismissed.value)
const complete = computed(() => finishedCount.value === queue.value.length)
const progress = computed(() => complete.value ? 100 : overallProgress.value)
const status = computed(() => {
  if (currentUpload.value) return '上传中'
  if (complete.value) return '上传完成'
  if (busy.value) return '正在处理'
  return outcomeSummary.value || '待上传'
})
const statusNames = {
  queued: '待上传', uploading: '上传中', success: '已保存', error: '上传失败', cancelled: '已取消', unknown: '结果待确认', blocked: '保存位置已变',
}

const sheet = ref<HTMLDialogElement | null>(null)
const expanded = ref(false)
const cancelButton = useUploadCancelButton(currentUpload, cancel)
const pendingCancel = shallowRef<typeof cancelButton.value>()

// 捕获触发确认时的请求，而不是在松开指针时重新查找「当前文件」。
const askCancel = computed(() => {
  const attempt = cancelButton.value
  if (!attempt) return
  return {
    'aria-description': attempt.attrs['aria-description'],
    onClick() {
      if (attempt === cancelButton.value) pendingCancel.value = attempt
    },
  }
})

function back() {
  if (pendingCancel.value) pendingCancel.value = undefined
  else expanded.value = false
}

function confirmCancel() {
  const attempt = pendingCancel.value
  pendingCancel.value = undefined
  attempt?.attrs.onClick()
}

watch(cancelButton, () => { pendingCancel.value = undefined }, { flush: 'sync' })
watch([expanded, pendingCancel, visible], () => {
  if (!visible.value || (!expanded.value && !pendingCancel.value)) {
    sheet.value?.close()
    return
  }
  if (!sheet.value) return
  if (!sheet.value.open) sheet.value.showModal()
  else sheet.value.querySelector<HTMLButtonElement>('[autofocus]')?.focus()
}, { flush: 'post' })
watch(() => route.fullPath, () => {
  expanded.value = false
  pendingCancel.value = undefined
})

function dismiss() {
  if (!active.value) dismissed.value = new Set(queue.value.map(item => item.id))
}

watchEffect(() => {
  const hidden = dismissed.value
  if (hidden && (active.value || !queue.value.length || queue.value.some(item => !hidden.has(item.id)))) {
    dismissed.value = undefined
  }
})
</script>

<template>
  <aside v-if="visible" class="transfer-dock" aria-label="上传任务">
    <div class="dock-peek ft-glass" :class="{ 'sheet-open': expanded || pendingCancel }">
      <button class="dock-open" type="button" aria-haspopup="dialog" :aria-label="active ? '查看上传进度' : '查看上传记录'"
        :title="currentUpload?.file.name" :aria-description="currentUpload?.file.name" @click="expanded = true" />
      <span class="dock-icon"><AppIcon :name="complete ? 'check' : !active && (failedCount || unknownCount) ? 'alert-triangle' : 'upload'" :size="18" /></span>
      <div class="dock-info">
        <div class="dock-row">
          <strong role="status">{{ status }}</strong>
          <span>已上传 {{ finishedCount }} / {{ queue.length }}</span>
        </div>
        <AppIcon name="chevron-down" :size="19" class="dock-disclosure" />
        <span v-if="stoppedNote && !active" class="dock-stop-note" aria-live="polite">{{ stoppedNote }}</span>
        <bdi v-if="currentUpload" class="dock-filename" aria-live="polite" aria-atomic="true">{{ currentUpload.file.name }}</bdi>
        <div v-if="active || complete" class="dock-row dock-progress">
          <span class="dock-progress-label" aria-hidden="true">总进度</span>
          <div class="dock-track" role="progressbar" aria-label="总上传进度" :aria-valuenow="progress">
            <span :style="{ width: `${progress}%` }" />
          </div>
          <span class="dock-percent" aria-hidden="true">{{ expanded ? '' : `${progress}%` }}</span>
        </div>
      </div>
      <button v-if="cancelButton" :key="cancelButton.key" v-bind="askCancel" type="button" class="dock-action dock-cancel" aria-label="停止本轮上传" aria-haspopup="dialog">停止本轮</button>
      <button v-else-if="!active" type="button" class="dock-action" aria-label="关闭上传浮窗" @click="dismiss"><AppIcon name="close" :size="18" /></button>
    </div>

    <dialog ref="sheet" class="dock-sheet" aria-labelledby="dock-heading" :aria-describedby="pendingCancel ? 'dock-stop-detail' : undefined" @cancel.prevent="back" @click.self="back">
      <div v-if="pendingCancel" class="dock-sheet-body">
        <header><h2 id="dock-heading">停止本轮上传？</h2></header>
        <div id="dock-stop-detail" class="dock-scroll">
          <strong><bdi>{{ pendingCancel.attrs['aria-description'] }}</bdi></strong>
          <p>将尝试停止当前上传，并跳过本轮后续文件。当前文件可能已保存。停止上传不会删除文件。</p>
        </div>
        <footer>
          <button type="button" class="ghost-btn" autofocus @click="back">继续上传</button>
          <button type="button" class="primary-btn danger" @click="confirmCancel">确认停止</button>
        </footer>
      </div>
      <div v-else-if="expanded" class="dock-sheet-body">
        <header>
          <h2 id="dock-heading">{{ active ? '上传进度' : '上传记录' }}</h2>
          <button type="button" class="icon-btn" aria-label="关闭详情" autofocus @click="back"><AppIcon name="close" /></button>
        </header>
        <div class="dock-scroll">
          <div class="dock-total" role="status">
            <strong>{{ status }}</strong>
            <span>已上传 {{ finishedCount }} / {{ queue.length }}</span>
            <span v-if="stoppedNote && !active" class="dock-stop-note">{{ stoppedNote }}</span>
          </div>
          <div v-if="active" class="dock-row dock-progress">
            <span aria-hidden="true">总进度</span>
            <div class="dock-track" role="progressbar" aria-label="总上传进度" :aria-valuenow="progress">
              <span :style="{ width: `${progress}%` }" />
            </div>
            <span class="dock-percent" aria-hidden="true">{{ progress }}%</span>
          </div>
          <ul>
            <li v-for="item in queue" :key="item.id" :data-status="item.status">
              <strong><bdi>{{ item.savedName || item.file.name }}</bdi></strong>
              <small>{{ formatBytes(item.file.size) }} · {{ statusNames[item.status] }}</small>
              <small v-if="item === currentUpload && currentSpeed >= 1">{{ formatSpeed(currentSpeed) }}</small>
              <small v-if="item.dirName">目标位置：<bdi>{{ item.dirName }}{{ item.path ? `/${item.path}` : '' }}</bdi></small>
              <small v-if="item.error" class="field-error">{{ item.error }}</small>
              <button v-if="item === currentUpload && cancelButton" :key="cancelButton.key" v-bind="askCancel" type="button" class="ghost-btn danger">停止本轮上传</button>
              <button v-else-if="isRetryableUpload(item)" class="ghost-btn" type="button" :aria-description="item.file.name" :disabled="active" @click="retry(item)">重试</button>
              <button v-else-if="item.status === 'unknown' && item.operationToken" class="ghost-btn" type="button" :aria-description="item.file.name" :disabled="active" @click="recheck(item)">查询结果</button>
            </li>
          </ul>
        </div>
        <footer>
          <button type="button" class="ghost-btn" @click="back">收起</button>
          <RouterLink to="/upload" class="primary-btn" @click="back">查看上传</RouterLink>
        </footer>
      </div>
    </dialog>
  </aside>
</template>

<style scoped>
.transfer-dock { width: min(100%, 414px); min-width: 0; container: upload-dock / inline-size; }
.dock-peek {
  --ft-radius: 20px; --ft-glass: var(--glass-strong);
  position: relative; display: grid; align-items: center; grid-template-columns: 34px minmax(0, 1fr) auto;
  gap: 10px; padding: 7px 6px 7px 12px; font-size: .83rem; line-height: 1.35;
}
.dock-peek.sheet-open { opacity: 0; }
.dock-action, .dock-open { color: var(--quiet); border: 0; background: transparent; padding: 0; }
.dock-open { position: absolute; inset: 0; z-index: 1; border-radius: inherit; }
.dock-open:active { scale: none; }
.dock-action { display: grid; place-items: center; position: relative; z-index: 2; min-height: 44px; min-width: 44px; border-radius: 14px; }
.dock-action:hover, .dock-open:hover { background: var(--tint); }
.dock-cancel { padding-inline: .4em; color: var(--danger); font-weight: 600; }
.dock-icon {
  display: grid; width: 34px; height: 34px; place-items: center; border-radius: 50%; color: var(--on-primary);
  background: var(--ft-fill); box-shadow: inset 0 1px 2px #ffffff91, 0 5px 14px -5px #414dd89c;
}
.dock-info { min-width: 0; display: grid; gap: 2px 4px; grid-template-columns: minmax(0, 1fr) auto; }
.dock-filename, .dock-info .dock-progress, .dock-stop-note { grid-column: 1 / -1; }
.dock-stop-note { flex-basis: 100%; }
.dock-row, .dock-total { display: flex; align-items: center; gap: 2px 8px; flex-wrap: wrap; color: var(--quiet); }
.dock-row strong, .dock-total strong { font-size: .92rem; color: var(--ink); overflow-wrap: anywhere; }
.dock-disclosure { align-self: center; color: var(--brand); transform: rotate(180deg); }
.dock-filename {
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2;
  white-space: pre-wrap; overflow: hidden; overflow-wrap: anywhere; font-size: .89rem;
}
.dock-progress { flex-wrap: nowrap; font-size: .79rem; }
.dock-track { flex: 1; min-width: 12px; height: 6px; border-radius: 6px; background: var(--tint); }
.dock-track span { display: block; height: 100%; border-radius: inherit; background: var(--ft-fill); }
.dock-percent { color: var(--brand); font-weight: 650; }

.dock-sheet {
  width: min(418px, 100% - 24px); max-width: none; max-height: none; margin: auto 24px 24px auto; padding: 0;
  background: var(--paper); color: var(--ink); border: 1px solid var(--rim); border-radius: 25px;
  box-shadow: var(--shadow-popup); overflow: hidden;
}
.dock-sheet::backdrop { background: var(--scrim); }
.dock-sheet-body { display: flex; flex-direction: column; max-height: min(740px, var(--workspace-height, 100dvh) - 36px); }
.dock-sheet header, .dock-sheet footer { display: flex; align-items: center; gap: 12px; padding: 12px 18px; }
.dock-sheet header { justify-content: space-between; }
.dock-sheet footer { border-top: 1px solid var(--line); }
.dock-sheet footer > * { flex: 1; min-width: 0; }
.dock-scroll { padding: 6px 18px 16px; overflow-y: auto; overscroll-behavior: contain; overflow-wrap: anywhere; }
.dock-scroll bdi { white-space: pre-wrap; }
.dock-scroll p { margin-top: 8px; color: var(--quiet); }
.dock-total { padding: 12px; border-radius: 14px; background: var(--tint); font-size: .9rem; }
.dock-scroll .dock-progress { margin-top: 10px; }
.dock-scroll ul { margin: 0; padding: 0; list-style: none; }
.dock-scroll li { display: grid; gap: 4px; grid-template-columns: minmax(0, 1fr); padding-block: 15px; }
.dock-scroll li + li { border-top: 1px solid var(--line); }
.dock-scroll li button { margin-top: 6px; justify-self: start; }
@media (max-width: 710px) {
  .dock-sheet { width: 100%; margin: auto 0 0; border-radius: 26px 26px 0 0; }
  .dock-sheet footer { padding-bottom: max(14px, env(safe-area-inset-bottom)); }
}
@media (max-width: 360px) {
  .dock-peek { gap: 6px; padding-inline: 9px 4px; }
}
/* At larger text sizes, reclaim the decorative icon's space before wrapping the file and progress. */
@container upload-dock (max-width: 17em) {
  .dock-peek { grid-template-columns: minmax(0, 1fr) auto; }
  .dock-icon { display: none; }
  .dock-cancel { max-width: 3em; }
}
@media (max-height: 465px) {
  .dock-peek { padding-block: 3px; }
  .dock-filename { -webkit-line-clamp: 1; }
  .dock-sheet header { padding-block: 6px; }
  .dock-sheet footer { padding-block: 6px max(6px, env(safe-area-inset-bottom)); }
  .dock-sheet { margin-bottom: 0; }
}
@media (forced-colors: active) {
  .dock-peek, .dock-sheet, .dock-track { border: 1px solid CanvasText; }
  .dock-track span { background: Highlight; forced-color-adjust: none; }
  .dock-open { border: none; }
}
</style>
