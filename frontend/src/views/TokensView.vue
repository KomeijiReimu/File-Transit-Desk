<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { ApiError, api } from '@/api'
import ConfirmDialog from '@/components/ConfirmDialog.vue'
import EmptyState from '@/components/EmptyState.vue'
import GlassSelect from '@/components/GlassSelect.vue'
import StateBlock from '@/components/StateBlock.vue'
import type { CreateTokenResponse, DirectoryInfo, ShareOriginCandidate, TokenInfo } from '@/types'
import { buildSharePath, buildShareUrl, configuredPublicShareOrigin, copyToClipboard, extractShareToken, formatDate } from '@/utils'
import { hasInvalidPathCharacters, isResourcePathText, resourcePathError, resourcePathPasteError } from '@/utils/resourcePath'

const tokens = ref<TokenInfo[]>([])
const dirs = ref<DirectoryInfo[]>([])
const shareOrigins = ref<ShareOriginCandidate[]>([])
const route = useRoute()
const createOpen = ref(Boolean(route.query.dirId || route.query.type))
const loading = ref(true)
const saving = ref(false)
const loadError = ref('')
const lastSuccessfulAt = ref<Date | null>(null)
const dataStale = ref(false)
const error = ref('')
const createdLink = ref('')
const createdPath = ref('')
const createdToken = ref('')
const copyState = ref('idle')
const rowCopyId = ref<string | number | null>(null)
const pendingDelete = ref<TokenInfo | null>(null)
const deleteError = ref('')
const deleting = ref(false)
const pendingRevoke = ref<TokenInfo | null>(null)
const revokeError = ref('')
const revoking = ref(false)
const dirSelectRef = ref<InstanceType<typeof GlassSelect> | null>(null)
const pathInputRef = ref<HTMLInputElement | null>(null)
let pathPasteRejected = false
const ttlInputRef = ref<HTMLInputElement | null>(null)
const maxUsesInputRef = ref<HTMLInputElement | null>(null)
let appliedInitialQuery = false

const form = reactive({ type: 'download' as 'download' | 'upload', dirId: '', path: '', ttlMinutes: 60, maxUses: 1 })
const fieldErrors = reactive({ dirId: '', path: '', ttlMinutes: '', maxUses: '' })
const typeOptions = [
  { label: '下载文件', value: 'download' },
  { label: '接收上传', value: 'upload' },
]
const selectedDir = computed(() => dirs.value.find((dir) => dir.id === form.dirId))
const selectedDirIsFile = computed(() => selectedDir.value?.type === 'file')
const pathPlaceholder = computed(() => selectedDirIsFile.value ? '已选择文件' : form.type === 'download' ? '例如 report.pdf 或 documents/report.pdf' : '留空则保存到共享位置')
const pathHelp = computed(() => selectedDirIsFile.value ? '' : form.type === 'download' ? '填写此共享位置下的文件路径。' : '填写接收文件的子文件夹路径。')
const usableDirs = computed(() => dirs.value.filter((dir) => form.type === 'download' ? dir.canDownload !== false && dir.allowDownload !== false : dir.type !== 'file' && Boolean(dir.canUpload || dir.allowUpload)))
const dirOptions = computed(() => usableDirs.value.map((dir) => ({
  label: dir.label || dir.name,
  value: dir.id,
})))

function tokenType(token: TokenInfo) {
  return token.type || token.kind || 'download'
}

function shareUrlFor(token: TokenInfo | CreateTokenResponse): string {
  // 后端只在创建响应返回一次明文 token；列表行若没有 url/token，就不再尝试拼出分享链接。
  const raw = token.url || token.link || token.token || ''
  const t = extractShareToken(raw)
  return t ? buildShareUrl(t) : ''
}

function sharePathFor(token: TokenInfo | CreateTokenResponse): string {
  const raw = token.url || token.link || token.token || ''
  const t = extractShareToken(raw)
  return t ? buildSharePath(t) : ''
}

const shareOriginOptions = computed(() => {
  const options: ShareOriginCandidate[] = []
  const seen = new Set<string>()
  const add = (item: ShareOriginCandidate) => {
    const origin = item.origin.replace(/\/+$/, '')
    if (!origin || seen.has(origin)) return
    seen.add(origin)
    options.push({ ...item, origin })
  }
  if (typeof window !== 'undefined') {
    add({ origin: window.location.origin, label: '当前访问地址', source: 'current' })
  }
  const configured = configuredPublicShareOrigin()
  if (configured) add({ origin: configured, label: '公开地址', source: 'configured' })
  shareOrigins.value.forEach(add)
  return options
})

const shareLinks = computed(() => shareOriginOptions.value.map((item) => ({
  ...item,
  displayLabel: shareOriginLabel(item),
  url: createdToken.value ? buildShareUrl(createdToken.value, item.origin) : '',
})))
const copyAnnouncement = computed(() => {
  if (copyState.value === 'err') return '复制失败，请手动选中文本。'
  if (copyState.value !== 'idle') return '已复制到剪贴板。'
  if (rowCopyId.value !== null) return '分享链接已复制到剪贴板。'
  return ''
})

function shareOriginLabel(item: ShareOriginCandidate) {
  if (item.source === 'current') return '当前'
  if (item.source === 'configured') return '公开'
  return '地址'
}

function tokenStatusLabel(token: TokenInfo) {
  if (token.revoked) return '已撤销'
  if (token.valid === false) {
    if (token.reason === 'expired') return '已过期'
    if (token.reason === 'exhausted') return '已用尽'
    if (token.reason === 'upload_quota_exhausted') return '容量已满'
    if (token.reason === 'resource_unavailable' || token.reason === 'resource_binding_invalid') return '内容不可用'
    if (token.reason === 'permission_disabled') return '权限已关闭'
    return '不可用'
  }
  return '可用'
}

function canCopyRow(token: TokenInfo) {
  return Boolean(shareUrlFor(token))
}

function canRevoke(token: TokenInfo) {
  // A consumed share can still have active download links or an upload in progress.
  return token.revoked !== true && token.reason !== 'revoked'
}

function deleteLabel(token: TokenInfo) {
  return canRevoke(token) ? '删除并失效' : '删除记录'
}

const deleteDialogTitle = computed(() => pendingDelete.value && canRevoke(pendingDelete.value) ? '删除并立即失效？' : '删除此分享记录？')
const deleteDialogMessage = computed(() => pendingDelete.value && canRevoke(pendingDelete.value)
  ? '删除后，此分享链接及其已生成的下载链接将立即失效，并移除这条记录。'
  : '此分享链接已不可用。删除后将移除记录，并使其已生成的下载链接失效。')
const deleteDialogDetail = computed(() => pendingDelete.value ? `${tokenType(pendingDelete.value) === 'upload' ? '上传' : '下载'} · ${pendingDelete.value.dirName || pendingDelete.value.dirId || pendingDelete.value.dir || '未知目录'} · ${pendingDelete.value.path || '/'}` : '')

function applyRouteQuery(force = false) {
  if (!force && appliedInitialQuery) return
  const queryType = route.query.type === 'upload' ? 'upload' : route.query.type === 'download' ? 'download' : ''
  if (queryType) form.type = queryType
  const queryDir = String(route.query.dirId || '')
  if (queryDir && usableDirs.value.some((dir) => dir.id === queryDir)) form.dirId = queryDir
  else if (!form.dirId || !usableDirs.value.some((dir) => dir.id === form.dirId)) form.dirId = usableDirs.value[0]?.id || ''
  if ('path' in route.query) {
    form.path = String(route.query.path || '')
    resetPathError()
  }
  if (selectedDirIsFile.value) form.path = ''
  appliedInitialQuery = true
}

async function load() {
  loading.value = true
  loadError.value = ''
  try {
    const [dirList, tokenList, originList] = await Promise.all([
      api.dirs(),
      api.tokens(),
      api.shareOrigins(typeof window !== 'undefined' ? window.location.origin : '').catch(() => [] as ShareOriginCandidate[]),
    ])
    dirs.value = dirList
    tokens.value = tokenList
    shareOrigins.value = originList
    applyRouteQuery(false)
    lastSuccessfulAt.value = new Date()
    dataStale.value = false
  } catch (err) {
    loadError.value = err instanceof ApiError ? err.message : '无法加载分享链接。'
    dataStale.value = lastSuccessfulAt.value !== null
  } finally {
    loading.value = false
  }
}

function resetPathError() {
  pathPasteRejected = false
  fieldErrors.path = ''
}

function onPathPaste(event: ClipboardEvent) {
  if (!hasInvalidPathCharacters(event.clipboardData?.getData('text/plain') ?? '')) return
  event.preventDefault()
  pathPasteRejected = true
  fieldErrors.path = resourcePathPasteError
}

async function validateForm() {
  fieldErrors.dirId = usableDirs.value.some((dir) => dir.id === form.dirId) ? '' : '请选择一个可用的共享位置。'
  fieldErrors.path = ''
  if (!selectedDirIsFile.value) {
    if (pathPasteRejected) fieldErrors.path = resourcePathPasteError
    else if (!isResourcePathText(form.path)) fieldErrors.path = resourcePathError
    else if (form.type === 'download' && !form.path) fieldErrors.path = '下载链接必须填写具体文件路径。'
  }
  fieldErrors.ttlMinutes = Number.isFinite(form.ttlMinutes) && form.ttlMinutes > 0 ? '' : '有效期必须大于 0 分钟。'
  fieldErrors.maxUses = Number.isFinite(form.maxUses) && form.maxUses > 0 ? '' : '最大次数必须大于 0。'
  await nextTick()
  if (fieldErrors.dirId) dirSelectRef.value?.focus()
  else if (fieldErrors.path) pathInputRef.value?.focus()
  else if (fieldErrors.ttlMinutes) ttlInputRef.value?.focus()
  else if (fieldErrors.maxUses) maxUsesInputRef.value?.focus()
  return !Object.values(fieldErrors).some(Boolean)
}

async function createToken() {
  if (!usableDirs.value.length) return
  error.value = ''
  createdLink.value = ''
  createdPath.value = ''
  createdToken.value = ''
  copyState.value = 'idle'
  if (!(await validateForm())) return
  saving.value = true
  try {
    const token = await api.createToken({ ...form, path: selectedDirIsFile.value ? '' : form.path })
    createdToken.value = token.token || extractShareToken(token.url || token.link || '')
    createdLink.value = shareUrlFor(token)
    createdPath.value = sharePathFor(token)
    await load()
  } catch (err) {
    error.value = err instanceof ApiError ? err.message : '分享链接创建失败。'
  } finally {
    saving.value = false
  }
}

async function copyCreated(value: string, okState: string) {
  if (!value) return
  const ok = await copyToClipboard(value)
  copyState.value = ok ? okState : 'err'
  window.setTimeout(() => { copyState.value = 'idle' }, 2200)
}

function selectReadonlyText(event: FocusEvent) {
  const input = event.target as HTMLInputElement | null
  input?.select()
}

watch(() => form.type, () => {
  if (!usableDirs.value.some((dir) => dir.id === form.dirId)) form.dirId = usableDirs.value[0]?.id || ''
  if (selectedDirIsFile.value) form.path = ''
})
watch(() => form.dirId, () => { fieldErrors.dirId = '' })
watch(selectedDirIsFile, (file) => {
  if (file) {
    form.path = ''
    resetPathError()
  }
})
watch(() => form.ttlMinutes, () => { fieldErrors.ttlMinutes = '' })
watch(() => form.maxUses, () => { fieldErrors.maxUses = '' })
watch(() => route.fullPath, () => applyRouteQuery(true))

async function copyRow(token: TokenInfo) {
  const url = shareUrlFor(token)
  if (!url) return
  const ok = await copyToClipboard(url)
  if (ok) {
    // 每行复制状态只短暂显示，避免刷新列表或切换页面后残留“已复制”。
    rowCopyId.value = token.id
    window.setTimeout(() => {
      if (rowCopyId.value === token.id) rowCopyId.value = null
    }, 1800)
  }
}

function requestRevoke(token: TokenInfo) {
  revokeError.value = ''
  pendingRevoke.value = token
}

async function confirmRevoke() {
  const token = pendingRevoke.value
  if (!token || revoking.value) return
  revokeError.value = ''
  revoking.value = true
  try {
    await api.revokeToken(token.id)
    pendingRevoke.value = null
    await load()
  } catch (err) {
    revokeError.value = err instanceof ApiError ? err.message : '分享链接撤销失败。'
  } finally {
    revoking.value = false
  }
}

function requestRemove(token: TokenInfo) {
  pendingDelete.value = token
  deleteError.value = ''
}

async function confirmRemove() {
  const token = pendingDelete.value
  if (!token || deleting.value) return
  error.value = ''
  deleteError.value = ''
  deleting.value = true
  try {
    // 删除失败时错误显示在弹窗内部，避免被遮罩后的页面级错误提示挡住。
    await api.deleteToken(token.id)
    tokens.value = tokens.value.filter((item) => item.id !== token.id)
    pendingDelete.value = null
  } catch (err) {
    deleteError.value = err instanceof ApiError ? err.message : '分享记录删除失败。'
  } finally {
    deleting.value = false
  }
}

onMounted(load)
</script>

<template>
  <section class="page-stack tokens-page">
    <header class="page-header">
      <h1>分享链接<span class="count-badge">{{ tokens.length }}</span></h1>
      <button class="primary-btn" type="button" @click="createOpen = !createOpen">{{ createOpen ? '收起表单' : '创建分享' }}</button>
    </header>

    <StateBlock :loading="loading && !lastSuccessfulAt" :error="!lastSuccessfulAt ? loadError : ''" retry-label="重新加载" @retry="load" />
    <div v-if="dataStale" class="alert info stale-alert" role="status">
      <span>刷新失败，当前显示的是 {{ lastSuccessfulAt?.toLocaleTimeString() }} 获取的旧数据。</span>
      <button class="ghost-btn" type="button" :disabled="loading" @click="load">立即重试</button>
    </div>
    <div v-if="error" class="alert error" role="alert">{{ error }}</div>
    <p class="visually-hidden" aria-live="polite">{{ copyAnnouncement }}</p>

    <div class="management-layout" :class="{ 'with-editor': createOpen }">
    <div v-if="createOpen && ((!loading && !loadError) || dirs.length || tokens.length)" class="management-editor">
      <form class="panel form-grid token-create-form" @submit.prevent="createToken">
        <h2>创建分享</h2>
        <label>类型
          <GlassSelect v-model="form.type" :options="typeOptions" aria-label="分享用途" />
        </label>
        <div v-if="!usableDirs.length" class="alert info state-error" role="status">
          <span>{{ form.type === 'download' ? '没有允许下载的共享位置。' : '没有允许上传的共享位置。' }}</span>
          <RouterLink class="ghost-btn" to="/config">前往设置</RouterLink>
        </div>
        <template v-else>
        <label>共享位置
          <GlassSelect ref="dirSelectRef" v-model="form.dirId" :options="dirOptions" aria-label="选择共享位置" placeholder="选择共享位置" :invalid="Boolean(fieldErrors.dirId)" described-by="token-dir-error" />
          <small v-if="fieldErrors.dirId" id="token-dir-error" class="field-error">{{ fieldErrors.dirId }}</small>
        </label>
        <label>路径
          <input ref="pathInputRef" v-model="form.path" :disabled="selectedDirIsFile" :placeholder="pathPlaceholder" :aria-invalid="Boolean(fieldErrors.path)" aria-describedby="token-path-help token-path-error" @input="resetPathError" @paste="onPathPaste" />
          <small v-if="pathHelp" id="token-path-help">{{ pathHelp }}</small>
          <small v-if="fieldErrors.path" id="token-path-error" class="field-error">{{ fieldErrors.path }}</small>
        </label>
        <div class="inline-fields">
          <label>有效期（分钟）
            <input ref="ttlInputRef" v-model.number="form.ttlMinutes" min="1" type="number" :aria-invalid="Boolean(fieldErrors.ttlMinutes)" aria-describedby="token-ttl-error" />
            <small v-if="fieldErrors.ttlMinutes" id="token-ttl-error" class="field-error">{{ fieldErrors.ttlMinutes }}</small>
          </label>
          <label>可使用次数
            <input ref="maxUsesInputRef" v-model.number="form.maxUses" min="1" type="number" :aria-invalid="Boolean(fieldErrors.maxUses)" aria-describedby="token-uses-error" />
            <small v-if="fieldErrors.maxUses" id="token-uses-error" class="field-error">{{ fieldErrors.maxUses }}</small>
          </label>
        </div>
        <button class="primary-btn" type="submit" :disabled="saving || !usableDirs.length">{{ saving ? '创建中…' : '生成链接' }}</button>
        </template>

        <div v-if="createdLink" class="created-link">
          <strong>分享已创建</strong>
          <small>链接只在此次创建后显示，请及时复制保存。</small>
          <div class="share-link-row">
            <span>分享链接</span>
            <input class="share-link-input" :value="createdLink" readonly aria-label="分享链接" @focus="selectReadonlyText" />
            <button class="mini-btn" type="button" @click="copyCreated(createdLink, 'link-ok')">{{ copyState === 'link-ok' ? '已复制' : '复制链接' }}</button>
          </div>
          <details><summary class="muted-text">其他地址与令牌</summary>
          <div class="share-link-list">
            <div class="share-link-row">
              <span>分享路径</span>
              <input class="share-link-input" :value="createdPath" readonly aria-label="分享路径" @focus="selectReadonlyText" />
              <button class="mini-btn" type="button" @click="copyCreated(createdPath, 'path-ok')">
                {{ copyState === 'path-ok' ? '✓ 已复制' : '复制' }}
              </button>
            </div>
            <div v-for="candidate in shareLinks" :key="candidate.origin" class="share-link-row">
              <span>{{ candidate.displayLabel }}</span>
              <input class="share-link-input" :value="candidate.url" readonly :aria-label="candidate.label" @focus="selectReadonlyText" />
              <button class="mini-btn" type="button" @click="copyCreated(candidate.url, `origin:${candidate.origin}`)">
                {{ copyState === `origin:${candidate.origin}` ? '✓ 已复制' : '复制' }}
              </button>
            </div>
            <div class="share-link-row">
              <span>令牌</span>
              <input class="share-link-input" :value="createdToken" readonly aria-label="令牌" @focus="selectReadonlyText" />
              <button class="mini-btn" type="button" @click="copyCreated(createdToken, 'token-ok')">
                {{ copyState === 'token-ok' ? '✓ 已复制' : '复制' }}
              </button>
            </div>
          </div>
          </details>
          <div class="created-actions">
            <span v-if="copyState === 'err'" class="copy-error">复制失败，请手动选中文本。</span>
            <a class="ghost-btn" :href="createdLink" target="_blank" rel="noopener">在新窗口打开</a>
          </div>
        </div>
      </form>
    </div>

    <div v-if="(!loading && !loadError) || tokens.length" class="table-card">
      <div v-if="tokens.length" class="table-scroll">
      <table class="data-table tokens-table">
        <thead><tr><th scope="col">类型</th><th scope="col">文件位置</th><th scope="col">使用</th><th scope="col">到期</th><th scope="col">状态</th><th scope="col">操作</th></tr></thead>
        <tbody>
          <tr v-for="token in tokens" :key="token.id">
            <td data-label="类型"><span class="pill">{{ tokenType(token) === 'upload' ? '上传' : '下载' }}</span></td>
            <td data-label="文件位置">{{ token.dirName || token.dirId || token.dir || '—' }}<br /><small>{{ token.path || '/' }}</small></td>
            <td data-label="使用">{{ token.uses ?? token.used ?? 0 }}{{ token.maxUses && token.maxUses > 0 ? ` / ${token.maxUses}` : ' 次 · 不限' }}</td>
            <td data-label="到期">{{ formatDate(token.expiresAt) }}</td>
            <td data-label="状态">
              <span class="pill" :class="token.revoked ? 'danger' : (token.valid === false ? 'muted' : 'ok')">
                {{ tokenStatusLabel(token) }}
              </span>
            </td>
            <td data-label="操作">
              <div class="row-actions">
                <button v-if="canCopyRow(token)" class="mini-btn" type="button" @click="copyRow(token)">
                  {{ rowCopyId === token.id ? '已复制' : '复制链接' }}
                </button>
                <button class="mini-btn" :disabled="!canRevoke(token)" :title="canRevoke(token) ? '让分享链接和已生成的下载链接失效' : '分享已撤销'" @click="requestRevoke(token)">撤销</button>
                <button class="mini-btn danger" :title="canRevoke(token) ? '删除记录并让链接失效' : '删除历史记录'" @click="requestRemove(token)">{{ deleteLabel(token) }}</button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
      </div>
      <EmptyState v-else-if="!loading && (!loadError || lastSuccessfulAt)" title="还没有分享链接" />
    </div>

    </div>
    <ConfirmDialog
      :open="Boolean(pendingRevoke)"
      title="撤销此分享链接？"
      message="此分享及其已生成的下载链接将立即失效。此操作无法撤销。"
      :detail="pendingRevoke ? `${tokenType(pendingRevoke) === 'upload' ? '上传' : '下载'} · ${pendingRevoke.dirName || pendingRevoke.dirId || pendingRevoke.dir || '未知目录'} · ${pendingRevoke.path || '/'}` : ''"
      :error="revokeError"
      confirm-label="确认撤销"
      :danger="true"
      :loading="revoking"
      @cancel="pendingRevoke = null"
      @confirm="confirmRevoke"
    />

    <ConfirmDialog
      :open="Boolean(pendingDelete)"
      :title="deleteDialogTitle"
      :message="deleteDialogMessage"
      :detail="deleteDialogDetail"
      :error="deleteError"
      :confirm-label="pendingDelete ? deleteLabel(pendingDelete) : '删除'"
      :danger="true"
      :loading="deleting"
      @cancel="pendingDelete = null"
      @confirm="confirmRemove"
    />
  </section>
</template>
