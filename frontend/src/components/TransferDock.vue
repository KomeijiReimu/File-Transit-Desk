<script setup lang="ts">
import { computed, shallowRef, watchEffect } from 'vue'
import { RouterLink, useRoute } from 'vue-router'
import AppIcon from '@/components/AppIcon.vue'
import { useSessionTransfers } from '@/services/transferSession'
import { formatSpeed } from '@/utils'

const route = useRoute()
const { queue, busy, uploading, overallProgress, finishedCount, currentSpeed, cancelCurrent, summary } = useSessionTransfers()

const dismissed = shallowRef<Set<string>>()
const active = computed(() => busy.value || uploading.value)
const visible = computed(() => route.name !== 'upload' && !route.meta?.public && queue.value.length > 0 && !dismissed.value)
const complete = computed(() => finishedCount.value === queue.value.length)
const progress = computed(() => complete.value ? 100 : overallProgress.value)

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
      <span class="dock-icon"><AppIcon name="arrow-up" :size="17" /></span>
      <strong role="status">{{ summary }}</strong>
      <RouterLink to="/upload" class="dock-link">
        查看上传<AppIcon name="chevron-down" :size="16" />
      </RouterLink>
    </div>
    <div class="dock-row">
      <div class="dock-track" role="progressbar" aria-label="总上传进度" :aria-valuenow="progress">
        <span :class="{ complete }" :style="{ width: `${progress}%` }" />
      </div>
      <span class="dock-percent">{{ progress }}%</span>
    </div>
    <div class="dock-row">
      <div class="dock-stats">
        <span>已上传 {{ finishedCount }} / {{ queue.length }}</span>
        <span v-if="uploading && currentSpeed >= 1">{{ formatSpeed(currentSpeed) }}</span>
      </div>
      <button v-if="uploading" type="button" class="dock-cancel" @click="cancelCurrent()">取消当前上传</button>
      <button v-else-if="!active" type="button" aria-label="关闭上传浮窗" @click="dismiss">关闭</button>
    </div>
  </aside>
</template>

<style scoped>
.transfer-dock {
  position: fixed;
  z-index: 50;
  right: clamp(12px, 2vw, 24px);
  bottom: var(--dock-bottom, 16px);
  box-sizing: border-box;
  width: min(368px, calc(100% - 24px));
  padding: 10px 16px;
  border: 1px solid var(--line);
  border-radius: 22px;
  color: var(--ink);
  background:
    linear-gradient(120deg, #70d9ff20, transparent 46%, #8875ff1a),
    color-mix(in srgb, var(--surface) 92%, transparent);
  box-shadow: inset 0 1px 0 #ffffff50, 0 12px 38px #17194e26, 0 2px 8px #17194e0d;
  -webkit-backdrop-filter: blur(24px) saturate(150%);
  backdrop-filter: blur(24px) saturate(150%);
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}

.dock-row, .dock-link, .dock-stats {
  display: flex;
  align-items: center;
  gap: 10px;
}

.dock-row + .dock-row { margin-top: 4px; }
.dock-row strong { flex: 1; font-size: 15px; }
.dock-icon {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border-radius: 10px;
  color: var(--primary-ink);
  background: linear-gradient(145deg, #52baff, var(--primary) 60%, #785af0);
  box-shadow: inset 0 1px 1px #ffffff70, 0 3px 9px #5157da30;
}

.dock-link, .dock-row button {
  flex-shrink: 0;
  min-height: 34px;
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
.dock-link:focus-visible, .dock-row button:focus-visible { outline: 2px solid var(--primary); }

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
  background: linear-gradient(90deg, #51c7ff, var(--primary), #8973fb);
}

.dock-track .complete { background: var(--success); }
.dock-percent { font-weight: 600; }
.dock-stats { flex: 1; flex-wrap: wrap; gap: 2px 12px; color: var(--muted); }

@media (prefers-reduced-motion: no-preference) {
  .dock-track span { transition: width .2s ease-out; }
}
</style>
