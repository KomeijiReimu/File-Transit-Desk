<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { ApiError, api } from '@/api'
import { currentSessionBinding } from '@/authEpoch'
import AppIcon from '@/components/AppIcon.vue'
import ConfirmDialog from '@/components/ConfirmDialog.vue'
import EmptyState from '@/components/EmptyState.vue'
import GlassSelect from '@/components/GlassSelect.vue'
import StateBlock from '@/components/StateBlock.vue'
import { createShare, shareTokenFrom } from '@/services/shareCreation'
import type { DirectoryInfo, ShareOriginCandidate, TokenInfo } from '@/types'
import { buildSharePath, buildShareUrl, configuredPublicShareOrigin, copyToClipboard, formatDate, linkNumberSuffix } from '@/utils'
import { hasInvalidPathCharacters, isResourcePathText, resourcePathError, resourcePathPasteError } from '@/utils/resourcePath'
import { isLoopbackAddress } from '@/utils/shareAddress'

const binding = currentSessionBinding()
let mounted = false
const active = () => mounted && !!binding && binding === currentSessionBinding()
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
const uncertainTarget = ref('')
const receipt = ref<{ id?: TokenInfo['id']; token: string; purpose: string; target: string; previous: boolean }>()
const receiptLabel = computed(() => receipt.value?.previous ? '上次创建' : '本次创建')
const createdToken = computed(() => receipt.value?.token || '')
const createdLink = computed(() => createdToken.value ? buildShareUrl(createdToken.value) : '')
const createdPath = computed(() => createdToken.value ? buildSharePath(createdToken.value) : '')
const primaryLocalOnly = computed(() => isLoopbackAddress(createdLink.value))
const copyState = ref('idle')
const rowCopy = ref<{ id: TokenInfo['id']; target: string; ok: boolean } | null>(null)
const rowCopyError = '链接复制失败，请重试。'
const createdCopyError = '复制失败，请选中对应的内容手动复制。'
let copyRequest = 0
let copyTimer: number | undefined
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
let listRequest = 0

const form = reactive({ type: 'download' as 'download' | 'upload', dirId: '', path: '', ttlMinutes: 60, maxUses: 1 })
const fieldErrors = reactive({ dirId: '', path: '', ttlMinutes: '', maxUses: '' })

function stepLimit(key: 'ttlMinutes' | 'maxUses', delta: number) {
  form[key] = Math.max(1, Number(form[key]) + delta)
}
const typeOptions = [
  { label: '下载文件', value: 'download' },
  { label: '接收上传', value: 'upload' },
]
const selectedDir = computed(() => dirs.value.find((dir) => dir.id === form.dirId))
const selectedDirIsFile = computed(() => selectedDir.value?.type === 'file')
const pathPlaceholder = computed(() => selectedDirIsFile.value ? '已选择文件' : form.type === 'download' ? '例如 report.pdf 或 documents/report.pdf' : '留空则保存到共享位置')
const pathHelp = computed(() => selectedDirIsFile.value ? '' : form.type === 'download' ? '填写此共享位置下的文件路径。' : '填写接收文件的子文件夹路径。')
const possibleDirs = computed(() => dirs.value.filter((dir) => form.type === 'download' ? dir.canDownload !== false && dir.allowDownload !== false : dir.type !== 'file' && Boolean(dir.canUpload || dir.allowUpload)))
const usableDirs = computed(() => possibleDirs.value.filter(dir => dir.accountAccess?.mode !== 'selected'))
const unavailableTarget = ref('')
const restrictedMessage = '访问范围限于指定账号和管理员，不能创建公开链接。'
const dirOptions = computed(() => usableDirs.value.map((dir) => ({
  label: dir.label || dir.name,
  value: dir.id,
})))

function tokenType(token: TokenInfo) {
  return token.type || token.kind || 'download'
}

function locationName(token: TokenInfo) {
  const dir = dirs.value.find(dir => dir.id === token.dirId)
  return token.dirName || dir?.label || dir?.name || token.dirId || token.dir || '未知位置'
}

function tokenTarget(token: TokenInfo) {
  return `${tokenType(token) === 'upload' ? '上传' : '下载'} · ${locationName(token)} · ${token.path || '/'}${linkNumberSuffix(token.id)}`
}

// 同一文件可以有多条分享，不能根据表单当前的路径猜测回执对应哪一条。
function matchesReceipt(token: TokenInfo) {
  const saved = receipt.value
  if (!saved) return false
  return saved.id != null ? String(token.id) === String(saved.id) : shareTokenFrom(token) === saved.token
}

function clearReceipt() {
  receipt.value = undefined
  clearCopyFeedback()
}

function unidentifiedReceipt(token: TokenInfo) {
  // 旧版创建响应可能没有 ID，列表也可能没有明文，不能根据同名文件判断。
  return receipt.value && receipt.value.id == null && !shareTokenFrom(token)
}

function receiptNotice(token: TokenInfo | null) {
  if (!token) return ''
  if (matchesReceipt(token)) return `这是${receiptLabel.value}的链接。`
  if (unidentifiedReceipt(token)) return '无法确认这条记录是否对应表单中的链接。继续后将不再显示该链接，如需保留，请先取消并复制。'
  return ''
}

function retireReceipt(token: TokenInfo) {
  if (matchesReceipt(token) || unidentifiedReceipt(token)) clearReceipt()
  else if (rowCopy.value?.id === token.id) clearCopyFeedback()
}

function shareUrlFor(token: TokenInfo): string {
  // 后端只在创建响应返回一次明文 token；列表行若没有 url/token，就不再尝试拼出分享链接。
  const t = shareTokenFrom(token)
  return t ? buildShareUrl(t) : ''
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
  if (configured) add({ origin: configured, label: '已配置地址', source: 'configured' })
  shareOrigins.value.forEach(add)
  return options
})

const shareLinks = computed(() => shareOriginOptions.value.map((item) => ({
  ...item,
  displayLabel: shareOriginLabel(item),
  localOnly: isLoopbackAddress(item.origin),
  url: createdToken.value ? buildShareUrl(createdToken.value, item.origin) : '',
})))
const copyAnnouncement = computed(() => {
  if (rowCopy.value) return `${rowCopy.value.target}：${rowCopy.value.ok ? '分享链接已复制到剪贴板。' : rowCopyError}`
  if (copyState.value === 'err') return createdCopyError
  if (copyState.value !== 'idle') return '已复制到剪贴板。'
  return ''
})

function shareOriginLabel(item: ShareOriginCandidate) {
  if (item.source === 'current') return '当前'
  if (item.source === 'configured') return '已配置'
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
  return canRevoke(token) && token.valid !== false && Boolean(shareUrlFor(token))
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
const deleteDialogDetail = computed(() => pendingDelete.value ? tokenTarget(pendingDelete.value) : '')

function clearUnavailableTarget(id: string) {
  unavailableTarget.value = dirs.value.some(dir => dir.id === id && dir.accountAccess?.mode === 'selected')
    ? restrictedMessage : '原共享位置已不可用，请重新选择。'
  form.dirId = ''
  form.path = ''
  resetPathError()
}

function applyRouteQuery(force = false) {
  if (!force && appliedInitialQuery) return
  const queryType = route.query.type === 'upload' ? 'upload' : route.query.type === 'download' ? 'download' : ''
  if (queryType) form.type = queryType
  const queryDir = String(route.query.dirId || '')
  if (queryDir && !usableDirs.value.some(dir => dir.id === queryDir)) {
    clearUnavailableTarget(queryDir)
    appliedInitialQuery = true
    return
  }
  if (queryDir) form.dirId = queryDir
  else if (!form.dirId || !usableDirs.value.some((dir) => dir.id === form.dirId)) form.dirId = usableDirs.value[0]?.id || ''
  if ('path' in route.query) {
    form.path = String(route.query.path || '')
    resetPathError()
  }
  if (selectedDirIsFile.value) form.path = ''
  appliedInitialQuery = true
}

async function load() {
  if (!active()) return
  // 较早的列表快照可能尚未包含新链接，不能用来清除之后才拿到的唯一明文。
  const request = ++listRequest
  const currentRequest = () => active() && request === listRequest
  loading.value = true
  loadError.value = ''
  try {
    const [dirList, tokenList, originList] = await Promise.all([
      api.dirs(),
      api.tokens(),
      api.shareOrigins(typeof window !== 'undefined' ? window.location.origin : '').catch(() => [] as ShareOriginCandidate[]),
    ])
    if (!currentRequest()) return
    dirs.value = dirList
    tokens.value = tokenList
    if (receipt.value?.id != null) {
      const current = tokenList.find(matchesReceipt)
      if (!current || !canRevoke(current) || current.valid === false) clearReceipt()
    }
    if (rowCopy.value) clearCopyFeedback()
    shareOrigins.value = originList
    if (appliedInitialQuery && form.dirId && !usableDirs.value.some(dir => dir.id === form.dirId)) clearUnavailableTarget(form.dirId)
    else applyRouteQuery(false)
    lastSuccessfulAt.value = new Date()
    dataStale.value = false
  } catch (err) {
    if (!currentRequest()) return
    loadError.value = err instanceof ApiError ? err.message : '无法加载分享链接。'
    dataStale.value = lastSuccessfulAt.value !== null
  } finally {
    if (currentRequest()) loading.value = false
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
  fieldErrors.ttlMinutes = Number.isSafeInteger(form.ttlMinutes) && form.ttlMinutes > 0 ? '' : '有效期（分钟）必须是正整数。'
  fieldErrors.maxUses = Number.isSafeInteger(form.maxUses) && form.maxUses > 0 ? '' : '可使用次数必须是正整数。'
  await nextTick()
  if (!active()) return false
  if (fieldErrors.dirId) dirSelectRef.value?.focus()
  else if (fieldErrors.path) pathInputRef.value?.focus()
  else if (fieldErrors.ttlMinutes) ttlInputRef.value?.focus()
  else if (fieldErrors.maxUses) maxUsesInputRef.value?.focus()
  return !Object.values(fieldErrors).some(Boolean)
}

async function createToken() {
  if (!active() || saving.value || uncertainTarget.value || !usableDirs.value.length) return
  saving.value = true
  try {
    error.value = ''
    if (!(await validateForm()) || !active()) return
    const payload = { ...form, path: selectedDirIsFile.value ? '' : form.path }
    const target = `${selectedDir.value?.label || selectedDir.value?.name || form.dirId} · ${payload.path || '/'}`
    // 列表无法取回明文。只有拿到新链接才替换旧回执，核对后也不能把旧链接标成新建结果。
    if (receipt.value) receipt.value.previous = true
    const result = await createShare(payload)
    if (!active()) return
    if (result.status === 'rejected') {
      error.value = result.message
      return
    }
    if (result.status === 'uncertain') {
      // 刷新只供人工核对；同一路径可以有多条分享，不能据此判断这次创建是否成功。
      uncertainTarget.value = target
    } else {
      clearCopyFeedback()
      const purpose = payload.type === 'download' ? '下载' : '收件'
      receipt.value = { id: result.id, token: result.token, purpose, target, previous: false }
    }
    await load()
  } finally {
    if (active()) saving.value = false
  }
}

function clearCopyFeedback() {
  copyRequest++
  window.clearTimeout(copyTimer)
  copyState.value = 'idle'
  rowCopy.value = null
}

async function copyValue(value: string, target: string | TokenInfo) {
  if (!active() || !value) return
  clearCopyFeedback()
  const request = copyRequest
  const ok = await copyToClipboard(value).catch(() => false)
  if (!active() || request !== copyRequest) return
  if (typeof target === 'string') copyState.value = ok ? target : 'err'
  else rowCopy.value = { id: target.id, target: tokenTarget(target), ok }
  if (ok) copyTimer = window.setTimeout(clearCopyFeedback, 2200)
}

function selectReadonlyText(event: FocusEvent) {
  const input = event.target as HTMLInputElement | null
  input?.select()
}

watch(() => form.type, () => {
  if (!unavailableTarget.value && !usableDirs.value.some((dir) => dir.id === form.dirId)) form.dirId = usableDirs.value[0]?.id || ''
  if (selectedDirIsFile.value) form.path = ''
})
watch(() => form.dirId, id => {
  fieldErrors.dirId = ''
  if (id) unavailableTarget.value = ''
})
watch(selectedDirIsFile, (file) => {
  if (file) {
    form.path = ''
    resetPathError()
  }
})
watch(() => form.ttlMinutes, () => { fieldErrors.ttlMinutes = '' })
watch(() => form.maxUses, () => { fieldErrors.maxUses = '' })
watch(() => route.fullPath, () => applyRouteQuery(true))

function copyRow(token: TokenInfo) {
  return copyValue(shareUrlFor(token), token)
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
    if (!active()) return
    retireReceipt(token)
    token.revoked = true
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
    if (!active()) return
    retireReceipt(token)
    tokens.value = tokens.value.filter((item) => item.id !== token.id)
    pendingDelete.value = null
    // 若还有较早的刷新，用删除后的快照替代它，避免把刚删除的记录放回列表。
    if (loading.value) await load()
  } catch (err) {
    deleteError.value = err instanceof ApiError ? err.message : '分享记录删除失败。'
  } finally {
    deleting.value = false
  }
}

onMounted(() => {
  mounted = true
  void load()
})
onBeforeUnmount(() => {
  mounted = false
  clearCopyFeedback()
})
</script>

<template>
  <section class="page-stack tokens-page">
    <header class="page-header">
      <h1>分享链接<span class="count-badge">{{ tokens.length }}</span></h1>
      <button :class="createOpen ? 'ghost-btn' : 'primary-btn'" type="button" :aria-expanded="createOpen" @click="createOpen = !createOpen">
        <AppIcon :name="createOpen ? 'close' : 'plus'" :size="18" />{{ createOpen ? '收起表单' : '创建分享' }}
      </button>
    </header>

    <StateBlock :loading="loading && !lastSuccessfulAt" :error="!lastSuccessfulAt ? loadError : ''" retry-label="重新加载" @retry="load" />
    <div v-if="dataStale" class="alert info stale-alert" role="status">
      <span>刷新失败，当前显示的是 {{ lastSuccessfulAt?.toLocaleTimeString() }} 获取的旧数据。</span>
      <button v-if="!uncertainTarget" class="ghost-btn" type="button" :disabled="loading" @click="load">刷新分享记录</button>
    </div>
    <div v-if="error" class="alert error" role="alert">{{ error }}</div>
    <div v-if="uncertainTarget" class="alert error" role="alert">
      <span>无法确认「{{ uncertainTarget }}」的分享链接是否已创建。请先核对下方的分享记录，重新创建可能会生成重复链接。</span>
      <button class="ghost-btn" type="button" :disabled="loading" @click="load">刷新分享记录</button>
      <button class="ghost-btn" type="button" :disabled="saving" @click="uncertainTarget = ''; createOpen = true">已了解，返回表单</button>
    </div>
    <p class="visually-hidden" aria-live="polite" aria-atomic="true">{{ copyAnnouncement }}</p>

    <div class="management-layout" :class="{ 'with-editor': createOpen }">
    <div v-if="createOpen && ((!loading && !loadError) || dirs.length || tokens.length)" class="management-editor">
      <form class="panel form-grid token-create-form" novalidate @submit.prevent="createToken">
        <h2>创建分享</h2>
        <label>类型
          <GlassSelect v-model="form.type" :options="typeOptions" aria-label="分享用途" />
        </label>
        <div v-if="!usableDirs.length" class="alert info state-error" role="status">
          <span>{{ possibleDirs.length ? restrictedMessage : form.type === 'download' ? '没有允许下载的共享位置。' : '没有允许上传的共享位置。' }}</span>
          <RouterLink class="ghost-btn" to="/config">前往设置</RouterLink>
        </div>
        <template v-else>
        <p v-if="unavailableTarget" role="status">{{ unavailableTarget }}</p>
        <label>共享位置
          <GlassSelect ref="dirSelectRef" v-model="form.dirId" :options="dirOptions" aria-label="选择共享位置" placeholder="选择共享位置" :invalid="Boolean(fieldErrors.dirId)" described-by="token-dir-error" />
          <small v-if="fieldErrors.dirId" id="token-dir-error" class="field-error">{{ fieldErrors.dirId }}</small>
        </label>
        <label>路径
          <input ref="pathInputRef" v-model="form.path" :disabled="selectedDirIsFile" :placeholder="pathPlaceholder" :aria-invalid="Boolean(fieldErrors.path)" aria-describedby="token-path-help token-path-error" @input="resetPathError" @paste="onPathPaste" />
          <small v-if="pathHelp" id="token-path-help">{{ pathHelp }}</small>
          <small v-if="fieldErrors.path" id="token-path-error" class="field-error">{{ fieldErrors.path }}</small>
        </label>
        <div class="token-limits">
          <div>
            <label for="token-ttl">有效期（分钟）</label>
            <div class="stepper">
              <button type="button" class="icon-btn" aria-label="减少有效期" :disabled="form.ttlMinutes <= 1" @click="stepLimit('ttlMinutes', -1)"><AppIcon name="minus" :size="17" /></button>
              <input id="token-ttl" ref="ttlInputRef" v-model.number="form.ttlMinutes" min="1" step="1" type="number" inputmode="numeric" :aria-invalid="Boolean(fieldErrors.ttlMinutes)" aria-describedby="token-ttl-error" />
              <button type="button" class="icon-btn" aria-label="增加有效期" @click="stepLimit('ttlMinutes', 1)"><AppIcon name="plus" :size="17" /></button>
            </div>
            <small v-if="fieldErrors.ttlMinutes" id="token-ttl-error" class="field-error">{{ fieldErrors.ttlMinutes }}</small>
          </div>
          <div>
            <label for="token-uses">可使用次数</label>
            <div class="stepper">
              <button type="button" class="icon-btn" aria-label="减少可使用次数" :disabled="form.maxUses <= 1" @click="stepLimit('maxUses', -1)"><AppIcon name="minus" :size="17" /></button>
              <input id="token-uses" ref="maxUsesInputRef" v-model.number="form.maxUses" min="1" step="1" type="number" inputmode="numeric" :aria-invalid="Boolean(fieldErrors.maxUses)" aria-describedby="token-uses-error" />
              <button type="button" class="icon-btn" aria-label="增加可使用次数" @click="stepLimit('maxUses', 1)"><AppIcon name="plus" :size="17" /></button>
            </div>
            <small v-if="fieldErrors.maxUses" id="token-uses-error" class="field-error">{{ fieldErrors.maxUses }}</small>
          </div>
        </div>
        <button class="primary-btn" type="submit" :disabled="saving || !!uncertainTarget || !usableDirs.length || !form.dirId">{{ uncertainTarget ? '等待核对' : saving ? '创建中…' : '生成链接' }}</button>
        </template>

        <div v-if="receipt" class="created-link">
          <strong id="created-target" role="status">{{ receipt.previous ? `上次创建的${receipt.purpose}链接` : `${receipt.purpose}链接已创建` }}：{{ receipt.target }}</strong>
          <small>链接只在此次创建后显示，请及时复制保存。</small>
          <div class="share-link-row">
            <span id="created-link-label">分享链接</span>
            <input class="share-link-input" :value="createdLink" readonly aria-label="分享链接" :aria-describedby="primaryLocalOnly ? 'created-target created-local-address' : 'created-target'" @focus="selectReadonlyText" />
            <button class="mini-btn" type="button" :aria-describedby="primaryLocalOnly ? 'created-target created-link-label created-local-address' : 'created-target created-link-label'" @click="copyValue(createdLink, 'link-ok')">{{ copyState === 'link-ok' ? '已复制' : '复制链接' }}</button>
            <span v-if="primaryLocalOnly" id="created-local-address">这个地址只能在本机打开。</span>
          </div>
          <details><summary class="muted-text">其他地址与令牌</summary>
          <div class="share-link-list">
            <div class="share-link-row">
              <span id="created-path-label">分享路径</span>
              <input class="share-link-input" :value="createdPath" readonly aria-label="分享路径" @focus="selectReadonlyText" />
              <button class="mini-btn" type="button" aria-describedby="created-target created-path-label" @click="copyValue(createdPath, 'path-ok')">
                {{ copyState === 'path-ok' ? '✓ 已复制' : '复制' }}
              </button>
            </div>
            <div v-for="(candidate, index) in shareLinks" :key="candidate.origin" class="share-link-row">
              <span :id="`created-origin-${index}`">{{ candidate.displayLabel }}<span v-if="candidate.localOnly"> · 仅本机</span><span class="visually-hidden">：{{ candidate.origin }}</span></span>
              <input class="share-link-input" :value="candidate.url" readonly :aria-label="candidate.label" :aria-describedby="`created-origin-${index}`" @focus="selectReadonlyText" />
              <button class="mini-btn" type="button" :aria-describedby="`created-target created-origin-${index}`" @click="copyValue(candidate.url, `origin:${candidate.origin}`)">
                {{ copyState === `origin:${candidate.origin}` ? '✓ 已复制' : '复制' }}
              </button>
            </div>
            <div class="share-link-row">
              <span id="created-token-label">令牌</span>
              <input class="share-link-input" :value="createdToken" readonly aria-label="令牌" @focus="selectReadonlyText" />
              <button class="mini-btn" type="button" aria-describedby="created-target created-token-label" @click="copyValue(createdToken, 'token-ok')">
                {{ copyState === 'token-ok' ? '✓ 已复制' : '复制' }}
              </button>
            </div>
          </div>
          </details>
          <div class="created-actions">
            <span v-if="copyState === 'err'" class="copy-error">{{ createdCopyError }}</span>
            <a class="ghost-btn" :href="createdLink" aria-describedby="created-target" target="_blank" rel="noopener">在新窗口打开</a>
          </div>
        </div>
      </form>
    </div>

    <div v-if="(!loading && !loadError) || tokens.length" class="table-card">
      <div v-if="tokens.length" class="table-scroll">
      <table class="data-table tokens-table">
        <thead><tr><th scope="col">类型</th><th scope="col">文件位置</th><th scope="col">使用</th><th scope="col">到期</th><th scope="col">状态</th><th scope="col">操作</th></tr></thead>
        <tbody>
          <tr v-for="(token, index) in tokens" :key="token.id" :class="{ 'is-receipt': matchesReceipt(token) }">
            <td data-label="类型"><span class="pill">{{ tokenType(token) === 'upload' ? '上传' : '下载' }}</span></td>
            <td :id="`token-target-${index}`" data-label="文件位置">{{ locationName(token) }}{{ linkNumberSuffix(token.id) }}<br /><small>{{ token.path || '/' }}</small><span v-if="matchesReceipt(token)" class="pill">{{ receiptLabel }}</span></td>
            <td data-label="使用">{{ token.uses ?? token.used ?? 0 }}{{ token.maxUses && token.maxUses > 0 ? ` / ${token.maxUses}` : ' 次 · 不限' }}</td>
            <td data-label="到期">{{ formatDate(token.expiresAt) }}</td>
            <td data-label="状态">
              <span class="pill" :class="token.revoked ? 'danger' : (token.valid === false ? 'muted' : 'ok')">
                {{ tokenStatusLabel(token) }}
              </span>
            </td>
            <td data-label="操作">
              <div class="row-actions">
                <button v-if="canCopyRow(token)" class="mini-btn" type="button" :aria-describedby="`token-target-${index}`" @click="copyRow(token)">
                  {{ rowCopy && rowCopy.id === token.id && rowCopy.ok ? '已复制' : '复制链接' }}
                </button>
                <button class="mini-btn" :aria-describedby="`token-target-${index}`" :disabled="!canRevoke(token)" :title="canRevoke(token) ? '让分享链接和已生成的下载链接失效' : '分享已撤销'" @click="requestRevoke(token)">撤销</button>
                <button class="mini-btn danger" :aria-describedby="`token-target-${index}`" :title="canRevoke(token) ? '删除记录并让链接失效' : '删除历史记录'" @click="requestRemove(token)">{{ deleteLabel(token) }}</button>
              </div>
              <span v-if="rowCopy && rowCopy.id === token.id && !rowCopy.ok" class="copy-error">{{ rowCopyError }}</span>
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
      :message="receiptNotice(pendingRevoke) + '此分享及其已生成的下载链接将立即失效。此操作无法撤销。'"
      :detail="pendingRevoke ? tokenTarget(pendingRevoke) : ''"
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
      :message="receiptNotice(pendingDelete) + deleteDialogMessage"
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
