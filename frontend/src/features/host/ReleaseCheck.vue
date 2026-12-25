<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { control, messageFor, type Release } from './control'
import HostDialog from './HostDialog.vue'
import HostIcon from './HostIcon.vue'

defineProps<{ version?: string }>()
defineEmits<{ close: [] }>()
const lifetime = new AbortController()
const release = ref<Release>()
const problem = ref('')
const download = computed(() => {
  if (!release.value?.url || release.value.current) return ''
  try {
    const url = new URL(release.value.url)
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href
  } catch { /* Never open a malformed release address. */ }
  return ''
})

async function check() {
  problem.value = ''
  release.value = undefined
  try {
    release.value = await control.update(lifetime.signal)
    if (!release.value?.version || (!release.value.current && !download.value)) {
      problem.value = '还没有可用的发布版本，请稍后再试。'
    }
  } catch (reason) {
    problem.value = messageFor(reason)
  }
}

// This component is mounted by the explicit “检查更新” button only.
void check()
onBeforeUnmount(() => lifetime.abort())
</script>

<template>
  <HostDialog title="检查更新" :pending="false" @close="$emit('close')">
    <div class="hd-confirm" role="status">
      <small v-if="version">当前版本 {{ version }}</small>
      <p v-if="problem" class="hd-error">{{ problem }}</p>
      <p v-else-if="!release">正在检查新版本…</p>
      <p v-else>{{ release.current ? '已是最新版本。' : `最新发布版本：${release.version}` }}</p>
    </div>
    <div class="hd-actions">
      <button class="hd-button" type="button" @click="$emit('close')">关闭</button>
      <button v-if="problem" class="hd-primary" type="button" @click="check">重试</button>
      <a v-else-if="download" :href="download" class="hd-primary" target="_blank" rel="noopener noreferrer">查看发布页<HostIcon name="external" :size="16" /></a>
    </div>
  </HostDialog>
</template>
