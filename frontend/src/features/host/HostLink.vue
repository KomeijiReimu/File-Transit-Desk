<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import type { LinkOptions, Resource } from './control'
import { isLoopback, shareKind } from './sharing'
import HostDialog from './HostDialog.vue'
import HostCode from './HostCode.vue'
import HostCopy from './HostCopy.vue'

const props = defineProps<{
  item: Resource
  origin: string
  path: string
  pending: boolean
  error: string
  generate: (options: LinkOptions) => Promise<void> | undefined
}>()
defineEmits<{ close: [] }>()
const minutes = ref(60)
const uses = ref(1)
const issued = ref(false)
const upload = computed(() => shareKind(props.item) === 'upload')
const url = computed(() => issued.value && !props.error && props.origin && props.path ? props.origin + props.path : '')
async function issue() {
  if (props.pending || !props.origin || !shareKind(props.item)) return
  issued.value = false
  await props.generate({ ttlMinutes: minutes.value, maxUses: uses.value })
  await nextTick()
  issued.value = !!props.path && !props.error
}
</script>

<template>
  <HostDialog :title="upload ? '临时收件链接' : '临时下载链接'" :pending="pending" @close="$emit('close')">
    <strong>{{ item.name }}</strong>
    <p v-if="isLoopback(origin)" class="hd-tip">这个地址只能在本机打开。</p>
    <p class="hd-tip">{{ upload ? '使用链接可直接上传，不能浏览文件夹。' : '使用链接可直接下载这个文件。' }}</p>
    <template v-if="url">
      <HostCode v-if="!isLoopback(origin)" :url="url" :alt="upload ? '临时收件二维码' : '临时下载二维码'" />
      <HostCopy :url="url" temporary />
      <p class="hd-tip">请在关闭前复制链接，之后无法再次查看。</p>
    </template>
    <form v-else class="hd-form" @submit.prevent="issue">
      <div class="hd-pair-fields">
        <label>有效期（分钟）<input v-model.number="minutes" type="number" min="1" step="1" required :disabled="pending" /></label>
        <label>可用次数<input v-model.number="uses" type="number" min="0" step="1" required :disabled="pending" /></label>
      </div>
      <small>可用次数填 0 表示不限次数。</small>
      <p v-if="error || !origin" role="alert" class="hd-error">{{ error || '暂无可用地址。' }}</p>
      <div class="hd-actions">
        <button class="hd-button" type="button" :disabled="pending" @click="$emit('close')">取消</button>
        <button class="hd-primary" type="submit" :disabled="pending || !origin || !shareKind(item)">{{ pending ? '正在生成…' : '生成链接' }}</button>
      </div>
    </form>
  </HostDialog>
</template>
