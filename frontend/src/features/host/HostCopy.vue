<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from 'vue'
import HostIcon from './HostIcon.vue'

const props = defineProps<{ url: string; temporary?: boolean }>()
const copied = ref(false)
const manual = ref(false)
const field = ref<HTMLInputElement>()
let timer: number | undefined
watch(() => props.url, () => { copied.value = manual.value = false })
onBeforeUnmount(() => window.clearTimeout(timer))
async function copy() {
  const url = props.url
  if (!url) return
  try {
    await navigator.clipboard.writeText(url)
    if (props.url !== url) return
    manual.value = false
    copied.value = true
    window.clearTimeout(timer)
    timer = window.setTimeout(() => { copied.value = false }, 2200)
  } catch {
    if (props.url !== url) return
    copied.value = false
    manual.value = true
    await nextTick()
    field.value?.focus()
    field.value?.select()
  }
}
</script>

<template>
  <div class="hd-copy">
    <button class="hd-inline" aria-label="复制链接" type="button" title="复制链接" @click="copy">
      <span v-if="!temporary" data-testid="host-address">{{ url }}</span>
      <span v-if="temporary || copied" role="status">{{ copied ? '已复制' : '复制链接' }}</span>
      <HostIcon :name="copied ? 'check' : 'copy'" :size="16" />
    </button>
    <small v-if="manual" role="alert">复制失败，请手动复制链接。</small>
    <input v-if="temporary || manual" ref="field" readonly :aria-label="temporary ? '临时链接' : '手动复制链接'" :value="url" @focus="field?.select()" />
  </div>
</template>
