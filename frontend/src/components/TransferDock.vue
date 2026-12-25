<script setup lang="ts">
import { computed, shallowRef, watchEffect } from 'vue'
import { RouterLink, useRoute } from 'vue-router'
import AppIcon from '@/components/AppIcon.vue'
import { useSessionTransfers } from '@/services/transferSession'
import { formatSpeed } from '@/utils'

const route = useRoute()
const { queue, busy, uploading, currentUpload, overallProgress, finishedCount, currentSpeed, cancel, summary } = useSessionTransfers()

const dismissed = shallowRef<Set<string>>()
const active = computed(() => busy.value || uploading.value)
const visible = computed(() => route.name !== 'upload' && !route.meta?.public && queue.value.length > 0 && !dismissed.value)
const complete = computed(() => finishedCount.value === queue.value.length)
const progress = computed(() => complete.value ? 100 : overallProgress.value)

// 把按钮绑定到渲染时的那次上传。队列已切换而界面还未更新时，旧点击不能取消下一个文件。
const cancelAction = computed(() => {
  const item = currentUpload.value
  if (!item) return
  const controller = item.controller
  return {
    'aria-description': item.file.name,
    onClick() {
      if (currentUpload.value === item && item.controller === controller) cancel(item)
    },
  }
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
    <div class="dock-row">
      <span class="dock-icon"><AppIcon :name="complete ? 'check' : 'upload'" :size="18" /></span>
      <strong role="status">{{ currentUpload ? '上传中' : summary }}</strong>
      <RouterLink to="/upload" class="dock-link">
        查看上传<AppIcon name="chevron-down" :size="16" />
      </RouterLink>
    </div>
    <bdi v-if="currentUpload" class="dock-filename" aria-live="polite" aria-atomic="true">{{ currentUpload.file.name }}</bdi>
    <div class="dock-row">
      <div class="dock-track" role="progressbar" aria-label="总上传进度" :aria-valuenow="progress">
        <span :class="{ complete }" :style="{ width: `${progress}%` }" />
      </div>
      <span class="dock-percent" aria-hidden="true">{{ progress }}%</span>
    </div>
    <div class="dock-row">
      <div class="dock-stats">
        <span>已上传 {{ finishedCount }} / {{ queue.length }}</span>
        <span v-if="uploading && currentSpeed >= 1">{{ formatSpeed(currentSpeed) }}</span>
      </div>
      <button v-if="currentUpload" :key="currentUpload.id" v-bind="cancelAction" type="button" class="dock-cancel">取消当前上传</button>
      <button v-else-if="!active" type="button" aria-label="关闭上传浮窗" @click="dismiss">关闭</button>
    </div>
  </aside>
</template>

<style scoped>
.transfer-dock {
  margin-top: 16px;
  min-width: 0;
  padding: 8px 16px;
  border: 1px solid var(--accent-line);
  border-radius: 17px;
  color: var(--ink);
  background: var(--tint);
  box-shadow: inset 0 1px var(--glint);
  font-size: .84rem;
  animation: web-sheet .38s var(--ease);
}

.dock-row, .dock-link, .dock-stats {
  display: flex;
  align-items: center;
  gap: 10px;
}

.dock-row + .dock-row { margin-top: 4px; }
.dock-row strong { flex: 1; min-width: 0; font-size: .94rem; overflow-wrap: anywhere; }
.dock-filename {
  display: block;
  margin-bottom: 10px;
  font-size: .97rem;
  font-weight: 600;
  line-height: 1.45;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.dock-icon {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border-radius: 10px;
  color: var(--brand);
  background: var(--raised);
  box-shadow: var(--shadow);
}

.dock-link, .dock-row button {
  flex-shrink: 0;
  min-height: 44px;
  margin-right: -8px;
  padding: 0 8px;
  border: 0;
  border-radius: 10px;
  color: var(--muted);
  background: transparent;
  text-decoration: none;
  font-weight: 600;
}

.dock-link { gap: 2px; color: var(--primary); }
.dock-link .app-icon { transform: rotate(-90deg); }
.dock-row .dock-cancel { color: var(--danger); }
.dock-link:hover, .dock-row button:hover { background: var(--surface-soft); }

.dock-track {
  flex: 1;
  height: 6px;
  border-radius: 6px;
  background: var(--line);
}

.dock-track span {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: linear-gradient(90deg, var(--primary-a), var(--glow));
}

.dock-track .complete { background: var(--success); }
.dock-percent { font-weight: 600; }
.dock-stats { flex: 1; flex-wrap: wrap; gap: 2px 12px; color: var(--muted); min-width: 0; overflow-wrap: anywhere; }

@media (prefers-reduced-motion: no-preference) {
  .dock-track span { transition: width .16s linear; }
}
@media (forced-colors: active) { .dock-track span { background: Highlight; forced-color-adjust: none; } }
</style>
