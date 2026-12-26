<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { api } from '@/api'
import FileSheet from './FileSheet.vue'
import { isAdmin } from '@/auth'
import { currentSessionBinding } from '@/authEpoch'
import { createShare } from '@/services/shareCreation'
import { buildShareUrl, configuredPublicShareOrigin, copyToClipboard } from '@/utils'
import { isLoopbackAddress } from '@/utils/shareAddress'

const props = defineProps<{
  dirId: string
  type: 'download' | 'upload'
  targets: { name: string; path: string }[]
}>()
defineEmits<{ close: [] }>()

const binding = currentSessionBinding()
let mounted = true
const active = () => mounted && isAdmin.value && binding === currentSessionBinding()
const title = computed(() => props.type === 'upload' ? '收件链接' : '下载链接')
const origin = ref('')
const localOnly = computed(() => isLoopbackAddress(origin.value))
const origins = ref(new Map<string, string>())
const ttlMinutes = ref(60)
const maxUses = ref(1)
const saving = ref(false)
const error = ref('')
const uncertainTarget = ref('')
const copied = ref('')
const results = ref<{ name: string; url: string }[]>([])

function addOrigin(value: string, label: string) {
  const address = value.replace(/\/+$/, '')
  if (/^https?:\/\//i.test(address) && !origins.value.has(address)) origins.value.set(address, label)
}

onMounted(async () => {
  addOrigin(window.location.origin, '当前地址')
  addOrigin(configuredPublicShareOrigin(), '已配置地址')
  try {
    const candidates = await api.shareOrigins(window.location.origin)
    if (!active()) return
    for (const item of candidates) {
      if (item.listenMatchStatus !== 'mismatch' && item.listenMatch !== false) addOrigin(item.origin, item.label)
    }
  } catch {
    // 服务地址不可用时仍允许手动选择当前或已配置的公开地址。
  }
})
onBeforeUnmount(() => { mounted = false })

async function createLinks() {
  if (!active() || saving.value || uncertainTarget.value || !origins.value.has(origin.value)) return
  if (![ttlMinutes.value, maxUses.value].every((value) => Number.isSafeInteger(value) && value > 0)) {
    error.value = '有效期和使用次数都需要填写正整数。'
    return
  }
  error.value = ''
  saving.value = true
  try {
    // 每个文件需要独立令牌。失败时保留仅返回一次的明文，重试从失败项继续。
    for (const target of props.targets.slice(results.value.length)) {
      if (!active()) return
      const result = await createShare({
        type: props.type, dirId: props.dirId, path: target.path,
        ttlMinutes: ttlMinutes.value, maxUses: maxUses.value,
      })
      if (!active()) return
      if (result.status === 'uncertain') {
        uncertainTarget.value = target.path || target.name || '/'
        return
      }
      if (result.status === 'rejected') {
        error.value = result.message
        return
      }
      results.value.push({ name: target.name, url: buildShareUrl(result.token, origin.value) })
    }
  } finally {
    saving.value = false
  }
}

async function copy(url: string) {
  if (!active()) return
  copied.value = await copyToClipboard(url) ? url : 'failed'
}
</script>

<template>
  <FileSheet class="file-share-panel" :title="title" :busy="saving" @close="$emit('close')">
    <p>{{ targets.length > 1 ? `为 ${targets.length} 个文件分别创建链接` : targets[0].name }}</p>
    <form v-if="results.length < targets.length" class="file-share-form" @submit.prevent="createLinks">
      <label>访问地址
        <select v-model="origin" required :disabled="saving || !!results.length" :aria-describedby="localOnly ? 'share-local-address' : undefined">
          <option value="" disabled>选择对方能访问的地址</option>
          <option v-for="[address, label] in origins" :key="address" :value="address">{{ label }} · {{ address }}</option>
        </select>
      </label>
      <label>有效期（分钟）<input v-model.number="ttlMinutes" type="number" required min="1" :disabled="saving || !!results.length" /></label>
      <label>每个链接可用次数<input v-model.number="maxUses" type="number" required min="1" :disabled="saving || !!results.length" /></label>
      <button class="primary-btn" type="submit" :disabled="saving || !origin || !!uncertainTarget">{{ uncertainTarget ? '等待核对' : saving ? '创建中…' : results.length ? '继续创建' : `创建${title}` }}</button>
    </form>
    <p v-if="localOnly" id="share-local-address" aria-live="polite">这个地址只能在本机打开。</p>
    <div v-if="uncertainTarget" class="alert error" role="alert">
      <span>无法确认「{{ uncertainTarget }}」的{{ title }}是否已创建。{{ results.length + 1 < targets.length ? '后续文件尚未处理。' : '' }}请先核对分享记录，重新创建可能会生成重复链接。</span>
      <RouterLink class="ghost-btn" :to="{ name: 'tokens' }" target="_blank" rel="noopener">查看分享记录</RouterLink>
      <button class="ghost-btn" type="button" @click="uncertainTarget = ''">已了解，返回表单</button>
    </div>
    <p v-if="error" class="alert error" role="alert">{{ error }}</p>
    <template v-if="results.length">
      <p role="status">已创建 {{ results.length }} 个链接。关闭或离开前请复制，之后无法再次查看。</p>
      <ul>
        <li v-for="(item, index) in results" :key="item.url">
          <span :id="`share-result-${index}`">{{ item.name }}</span>
          <input type="text" readonly :value="item.url" :aria-label="`${item.name} 的${title}`" :aria-describedby="localOnly ? 'share-local-address' : undefined" />
          <button type="button" class="ghost-btn" :aria-describedby="localOnly ? `share-result-${index} share-local-address` : `share-result-${index}`" @click="copy(item.url)">{{ copied === item.url ? '已复制' : '复制链接' }}</button>
        </li>
      </ul>
      <p v-if="copied === 'failed'" role="alert">复制失败，请手动复制链接。</p>
    </template>
    <RouterLink v-if="targets.length === 1 && !results.length && !uncertainTarget" :to="{ name: 'tokens', query: { type, dirId, path: targets[0].path } }">在分享链接页设置</RouterLink>
  </FileSheet>
</template>
