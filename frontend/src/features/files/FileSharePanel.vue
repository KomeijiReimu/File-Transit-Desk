<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { ApiError, api } from '@/api'
import { isAdmin } from '@/auth'
import { currentSessionBinding } from '@/authEpoch'
import { buildShareUrl, configuredPublicShareOrigin, copyToClipboard, extractShareToken } from '@/utils'

const props = defineProps<{
  dirId: string
  type: 'download' | 'upload'
  targets: { name: string; path: string }[]
}>()
defineEmits<{ close: [] }>()

const binding = currentSessionBinding()
let mounted = true
const active = () => mounted && isAdmin.value && binding === currentSessionBinding()
const heading = ref<HTMLElement>()
const title = computed(() => props.type === 'upload' ? '收件链接' : '下载链接')
const origin = ref('')
const origins = ref(new Map<string, string>())
const ttlMinutes = ref(60)
const maxUses = ref(1)
const saving = ref(false)
const error = ref('')
const copied = ref('')
const results = ref<{ name: string; url: string }[]>([])

function addOrigin(value: string, label: string) {
  const address = value.replace(/\/+$/, '')
  if (/^https?:\/\//i.test(address) && !origins.value.has(address)) origins.value.set(address, label)
}

onMounted(async () => {
  heading.value?.focus()
  addOrigin(window.location.origin, '当前地址')
  addOrigin(configuredPublicShareOrigin(), '公开地址')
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
  if (!active() || saving.value || !origins.value.has(origin.value)) return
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
      const response = await api.createToken({
        type: props.type, dirId: props.dirId, path: target.path,
        ttlMinutes: ttlMinutes.value, maxUses: maxUses.value,
      })
      if (!active()) return
      const token = response.token || extractShareToken(response.url || response.link)
      if (!token) {
        error.value = '未收到链接，请到临时分享页检查创建结果。'
        return
      }
      results.value.push({ name: target.name, url: buildShareUrl(token, origin.value) })
    }
  } catch (err) {
    if (active()) error.value = err instanceof ApiError ? err.message : '链接创建失败，请稍后重试。'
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
  <section class="file-share-panel" aria-labelledby="file-share-title">
    <header>
      <h2 id="file-share-title" ref="heading" tabindex="-1">{{ title }}</h2>
      <button type="button" class="ghost-btn" :disabled="saving" @click="$emit('close')">关闭</button>
    </header>
    <p>{{ targets.length > 1 ? `为 ${targets.length} 个文件分别创建链接` : targets[0].name }}</p>
    <form v-if="results.length < targets.length" class="file-share-form" @submit.prevent="createLinks">
      <label>访问地址
        <select v-model="origin" required :disabled="saving || !!results.length">
          <option value="" disabled>选择对方能访问的地址</option>
          <option v-for="[address, label] in origins" :key="address" :value="address">{{ label }} · {{ address }}</option>
        </select>
      </label>
      <label>有效期（分钟）<input v-model.number="ttlMinutes" type="number" required min="1" :disabled="saving || !!results.length" /></label>
      <label>每个链接可用次数<input v-model.number="maxUses" type="number" required min="1" :disabled="saving || !!results.length" /></label>
      <button class="primary-btn" type="submit" :disabled="saving || !origin">{{ saving ? '创建中…' : results.length ? '继续创建' : `创建${title}` }}</button>
    </form>
    <p v-if="error" class="alert error" role="alert">{{ error }}</p>
    <template v-if="results.length">
      <p role="status">已创建 {{ results.length }} 个链接。关闭或离开前请复制，之后无法再次查看。</p>
      <ul>
        <li v-for="item in results" :key="item.url">
          <span>{{ item.name }}</span>
          <input type="text" readonly :value="item.url" :aria-label="`${item.name} 的${title}`" />
          <button type="button" class="ghost-btn" @click="copy(item.url)">{{ copied === item.url ? '已复制' : '复制链接' }}</button>
        </li>
      </ul>
      <p v-if="copied === 'failed'" role="alert">复制失败，请手动复制链接。</p>
    </template>
    <RouterLink v-if="targets.length === 1 && !results.length" :to="{ name: 'tokens', query: { type, dirId, path: targets[0].path } }">在临时分享页设置</RouterLink>
  </section>
</template>
