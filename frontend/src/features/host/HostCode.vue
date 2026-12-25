<script setup lang="ts">
import { ref, watch } from 'vue'
import { toDataURL } from 'qrcode'

const props = defineProps<{ url: string; alt: string }>()
const image = ref('')
const failed = ref(false)
watch(() => props.url, async (url, _, invalidate) => {
  let current = true
  invalidate(() => { current = false })
  image.value = ''
  failed.value = false
  if (!url) return
  try {
    const data = await toDataURL(url, { margin: 4, width: 640, errorCorrectionLevel: 'M', color: { dark: '#101733', light: '#ffffff' } })
    if (current) image.value = data
  } catch {
    if (current) failed.value = true
  }
}, { immediate: true })
</script>

<template>
  <div class="hd-code">
    <img v-if="image" :src="image" :alt="alt" />
    <span v-else role="status">{{ failed ? '无法生成二维码，请复制链接。' : '正在生成二维码…' }}</span>
  </div>
</template>
