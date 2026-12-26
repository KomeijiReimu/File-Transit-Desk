<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'
import { ApiError, api } from '@/api'
import { authState } from '@/auth'
import { accountScope, authorizationChanges, copyAccountAccess, resourceDraft, resourceTypeLabel } from '@/features/settings/resource'
import AccountAccessPicker from '@/components/AccountAccessPicker.vue'
import { hasInvalidPathCharacters, isResourcePathText, resourcePathError, resourcePathPasteError } from '@/utils/resourcePath'
import AppIcon from '@/components/AppIcon.vue'
import ConfirmDialog from '@/components/ConfirmDialog.vue'
import EmptyState from '@/components/EmptyState.vue'
import GlassSelect from '@/components/GlassSelect.vue'
import ServiceAddressesCard from '@/components/ServiceAddressesCard.vue'
import ServerFilePicker from '@/components/ServerFilePicker.vue'
import StateBlock from '@/components/StateBlock.vue'
import type { AccountAccess, DirectoryInfo, FilePickerSelection, ResourcePayload, SafeConfig, UploadPolicyPayload } from '@/types'

const configData = ref<SafeConfig | null>(null)
const binding = authState.user?.sessionBinding
const activeAdmin = computed(() => Boolean(binding) && authState.status === 'authenticated'
  && authState.authenticated && authState.role === 'admin' && authState.user?.sessionBinding === binding)
let disposed = false
const loading = ref(true)
const saving = ref(false)
const policySaving = ref(false)
const error = ref('')
const loadError = ref('')
const lastSuccessfulAt = ref<Date | null>(null)
const dataStale = ref(false)
const success = ref('')
const policySuccess = ref('')
const accountSuccess = ref('')
const editingId = ref<string | null>(null)
const pendingResource = ref<{ payload: ResourcePayload; detail: string } | null>(null)
const pendingDelete = ref<DirectoryInfo | null>(null)
const pendingUploadPolicy = ref<UploadPolicyPayload | null>(null)
const deleteError = ref('')
const policyError = ref('')
const pickerOpen = ref(false)
const resourceFormOpen = ref(false)
const accountSaving = ref(false)
const busy = computed(() => loading.value || saving.value || policySaving.value || accountSaving.value)
const canSave = computed(() => activeAdmin.value && configData.value?.configWritable && !busy.value)
const accountError = ref('')
const accountPolicy = reactive({ registrationEnabled: false, registrationApprovalRequired: true, totpEnabled: false })
const accountBaseline = ref(JSON.stringify(accountPolicy))
const accountDirty = computed(() => JSON.stringify(accountPolicy) !== accountBaseline.value)
const resourceFormRef = ref<HTMLFormElement | null>(null)
const idInputRef = ref<HTMLInputElement | null>(null)
const advancedRef = ref<HTMLDetailsElement | null>(null)
const accessErrorRef = ref<HTMLElement | null>(null)
const nameInputRef = ref<HTMLInputElement | null>(null)
const pathInputRef = ref<HTMLInputElement | null>(null)
let pathPasteRejected = false
const permissionGroupRef = ref<HTMLFieldSetElement | null>(null)
const pendingEdit = ref<DirectoryInfo | null>(null)
const pendingDiscardAction = ref<'leave' | 'reset' | 'reload' | ''>('')
let resolveLeave: ((allow: boolean) => void) | undefined

const form = reactive<ResourcePayload & { accountAccess: AccountAccess }>({
  id: '',
  name: '',
  type: 'directory',
  path: '',
  allowDownload: true,
  allowUpload: false,
  accountAccess: { mode: 'all' },
})

const uploadPolicy = reactive({
  allowedText: '',
  blockedText: '',
})
const fieldErrors = reactive({ id: '', name: '', path: '', permissions: '', access: '' })

const resources = computed(() => configData.value?.resources || [])
const storage = computed(() => configData.value?.storage)
const tokens = computed(() => configData.value?.tokens)
const downloads = computed(() => configData.value?.downloads)
const editing = computed(() => Boolean(editingId.value))
const uploadOnly = computed(() => form.type === 'directory' && form.allowUpload && !form.allowDownload)
const previouslyBlockedFile = computed(() => {
  const current = resources.value.find(item => item.id === editingId.value)
  return current?.type === 'file' && !resourceDraft(current).allowDownload
})
const formSignature = computed(() => {
  const accountAccess = copyAccountAccess(form.accountAccess)
  accountAccess.members?.sort()
  return JSON.stringify({ ...form, accountAccess })
})
const policySignature = computed(() => JSON.stringify(uploadPolicy))
const formBaseline = ref(formSignature.value)
const policyBaseline = ref(policySignature.value)
const formDirty = computed(() => formSignature.value !== formBaseline.value)
const policyDirty = computed(() => policySignature.value !== policyBaseline.value)
const dirtySections = computed(() => [
  formDirty.value && '共享位置',
  policyDirty.value && '上传文件类型',
  accountDirty.value && '登录与注册',
].filter(Boolean).join('、'))
const discardDialogOpen = computed(() => Boolean(pendingEdit.value) || Boolean(pendingDiscardAction.value))
const typeOptions = [
  { label: '目录', value: 'directory' },
  { label: '单文件', value: 'file' },
]

function resourceType(resource: DirectoryInfo) {
  return resource.type === 'file' ? 'file' : 'directory'
}

async function loadAccessPage(page: number, signal: AbortSignal) {
  if (disposed || !activeAdmin.value || signal.aborted) throw new DOMException('请求已取消', 'AbortError')
  const result = await api.users({ page, pageSize: 20 }, signal)
  if (disposed || !activeAdmin.value || signal.aborted) throw new DOMException('请求已取消', 'AbortError')
  return result
}

function resetForm() {
  pathPasteRejected = false
  error.value = ''
  resourceFormOpen.value = false
  editingId.value = null
  Object.assign(form, resourceDraft({ id: '', name: '' }))
  Object.assign(fieldErrors, { id: '', name: '', path: '', permissions: '', access: '' })
  formBaseline.value = formSignature.value
}

function syncUploadPolicy() {
  uploadPolicy.allowedText = storage.value?.allowedExtensions.join('\n') || ''
  uploadPolicy.blockedText = storage.value?.blockedExtensions.join('\n') || ''
  policyBaseline.value = policySignature.value
}

function applyEditResource(resource: DirectoryInfo) {
  pathPasteRejected = false
  resourceFormOpen.value = true
  editingId.value = resource.id
  Object.assign(form, resourceDraft(resource))
  success.value = ''
  error.value = ''
  Object.assign(fieldErrors, { id: '', name: '', path: '', permissions: '', access: '' })
  formBaseline.value = formSignature.value
  void nextTick(() => {
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    resourceFormRef.value?.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' })
    nameInputRef.value?.focus({ preventScroll: true })
  })
}

function requestEditResource(resource: DirectoryInfo) {
  if (formDirty.value) {
    pendingEdit.value = resource
    pendingDiscardAction.value = ''
    return
  }
  applyEditResource(resource)
}

function requestResetForm() {
  if (!formDirty.value) {
    resetForm()
    return
  }
  pendingEdit.value = null
  pendingDiscardAction.value = 'reset'
}

function requestReload() {
  if (busy.value) return
  if (!dirtySections.value) {
    void load()
    return
  }
  pendingEdit.value = null
  pendingDiscardAction.value = 'reload'
}

async function load(preserveEdits = false) {
  if (disposed || !activeAdmin.value) return
  loading.value = true
  loadError.value = ''
  try {
    const data = await api.safeConfig()
    if (disposed || !activeAdmin.value) return
    configData.value = data
    // 刷新失败时保留所有输入；保存共享位置后的刷新也不能覆盖其他分区的草稿。
    if (!preserveEdits) {
      resetForm()
      success.value = policySuccess.value = accountSuccess.value = ''
      policyError.value = accountError.value = ''
    }
    if (!preserveEdits || !policyDirty.value) syncUploadPolicy()
    if (!preserveEdits || !accountDirty.value) {
      Object.assign(accountPolicy, configData.value.accounts)
      accountBaseline.value = JSON.stringify(accountPolicy)
    }
    lastSuccessfulAt.value = new Date()
    dataStale.value = false
  } catch (err) {
    loadError.value = err instanceof ApiError ? err.message : '配置加载失败。'
    dataStale.value = lastSuccessfulAt.value !== null
  } finally {
    loading.value = false
  }
}

async function validateResourceForm() {
  fieldErrors.id = !editing.value && form.id && !/^[a-zA-Z0-9_-]+$/.test(form.id)
    ? '共享标识只能包含字母、数字、短横线和下划线。' : ''
  if (fieldErrors.id && advancedRef.value) advancedRef.value.open = true
  fieldErrors.name = form.name.trim() ? '' : '请输入显示名称。'
  fieldErrors.path = pathPasteRejected ? resourcePathPasteError
    : !form.path ? '请输入或选择服务器路径。' : isResourcePathText(form.path) ? '' : resourcePathError
  fieldErrors.permissions = form.type === 'file' || form.allowDownload || form.allowUpload ? '' : '目录资源至少需要允许下载或上传其中一项。'
  fieldErrors.access = form.accountAccess?.mode === 'all' || (form.accountAccess?.mode === 'selected' && form.accountAccess.members?.length)
    ? '' : '请至少选择一个可访问此位置的账号。'
  await nextTick()
  if (fieldErrors.id) idInputRef.value?.focus()
  else if (fieldErrors.name) nameInputRef.value?.focus()
  else if (fieldErrors.path) pathInputRef.value?.focus()
  else if (fieldErrors.permissions) permissionGroupRef.value?.focus()
  else if (fieldErrors.access) accessErrorRef.value?.focus()
  return !Object.values(fieldErrors).some(Boolean)
}

function parseExtensions(text: string, list: '允许列表' | '禁止列表') {
  const values = text.split(/[\s,，;；]+/).map((item) => item.trim()).filter(Boolean)
  const normalized: string[] = []
  const seen = new Set<string>()
  for (const raw of values) {
    let ext = raw.toLowerCase()
    if (ext === '*') throw new Error('不支持使用 *。允许列表留空时，除禁止列表中的文件类型外均可上传。')
    if (!ext.startsWith('.')) ext = `.${ext}`
    if (!/^\.[a-z0-9][a-z0-9+_-]{0,31}$/.test(ext)) throw new Error(`${list}中的扩展名格式不正确：${raw}`)
    if (!seen.has(ext)) {
      seen.add(ext)
      normalized.push(ext)
    }
  }
  return normalized
}

async function saveUploadPolicy(payload: UploadPolicyPayload) {
  if (!canSave.value) return
  policySaving.value = true
  policyError.value = ''
  policySuccess.value = ''
  try {
    const saved = await api.updateUploadPolicy(payload)
    if (configData.value) {
      configData.value.storage.allowedExtensions = saved.allowedExtensions
      configData.value.storage.blockedExtensions = saved.blockedExtensions
    }
    syncUploadPolicy()
    policySuccess.value = '上传限制已保存。'
  } catch (err) {
    policyError.value = err instanceof ApiError ? err.message : '上传限制保存失败。'
  } finally {
    policySaving.value = false
    pendingUploadPolicy.value = null
  }
}

function submitUploadPolicy() {
  if (!canSave.value || !policyDirty.value) return
  policyError.value = ''
  let payload: UploadPolicyPayload
  try {
    payload = {
      allowedExtensions: parseExtensions(uploadPolicy.allowedText, '允许列表'),
      blockedExtensions: parseExtensions(uploadPolicy.blockedText, '禁止列表'),
    }
  } catch (err) {
    policyError.value = err instanceof Error ? err.message : '扩展名格式不正确。'
    return
  }
  const overlap = payload.allowedExtensions.find((ext) => payload.blockedExtensions.includes(ext))
  if (overlap) {
    policyError.value = `${overlap} 不能同时出现在允许列表和禁止列表中。`
    return
  }
  if ((configData.value?.storage.blockedExtensions.length ?? 0) > 0 && !payload.blockedExtensions.length) {
    pendingUploadPolicy.value = payload
    return
  }
  void saveUploadPolicy(payload)
}

function onPathInput() {
  pathPasteRejected = false
  fieldErrors.path = ''
}

function onPathPaste(event: ClipboardEvent) {
  // 单行输入框会在 input 事件前删除换行。拒绝粘贴后也不能提交原来的路径。
  if (!hasInvalidPathCharacters(event.clipboardData?.getData('text/plain') ?? '')) return
  event.preventDefault()
  pathPasteRejected = true
  fieldErrors.path = resourcePathPasteError
  pathInputRef.value?.focus()
}

function handlePick(selection: FilePickerSelection) {
  onPathInput()
  form.type = selection.type
  form.path = selection.absolutePath
  const leaf = selection.absolutePath.split(/[\\/]/).filter(Boolean).pop() || selection.rootId
  if (!form.name.trim()) form.name = leaf
}

async function submitResource() {
  if (!canSave.value || pendingResource.value || (editing.value && !formDirty.value)) return
  error.value = ''
  success.value = ''
  if (!(await validateResourceForm())) return
  const payload: ResourcePayload = { ...form, accountAccess: copyAccountAccess(form.accountAccess) }
  if (payload.type === 'file') {
    // Changing a legacy file's name or audience must not re-enable downloads.
    payload.allowUpload = false
  }
  const current = resources.value.find((item) => item.id === editingId.value)
  if (editing.value && !current) {
    error.value = '找不到此共享位置，请刷新后重试。'
    return
  }
  const detail = current && authorizationChanges(current, payload)
  if (detail) {
    pendingResource.value = { payload, detail: current?.root === payload.path ? `${payload.path} · ${detail}` : detail }
    return
  }
  await saveResource(payload)
}

async function saveResource(payload: ResourcePayload) {
  if (!canSave.value || disposed) return
  pendingResource.value = null
  saving.value = true
  try {
    const saved = editingId.value ? await api.updateResource(editingId.value, payload) : await api.createResource(payload)
    if (disposed || !activeAdmin.value) return
    if (configData.value) {
      configData.value.resources = editingId.value
        ? resources.value.map((item) => item.id === editingId.value ? saved : item)
        : [...resources.value, saved]
    }
    success.value = editingId.value ? '共享位置已更新。' : '共享位置已添加。'
    resetForm()
    await load(true)
  } catch (err) {
    error.value = err instanceof ApiError ? err.message : '保存共享资源失败。'
  } finally {
    saving.value = false
  }
}

function closeDiscard(allowLeave = false) {
  pendingEdit.value = null
  pendingDiscardAction.value = ''
  resolveLeave?.(allowLeave)
  resolveLeave = undefined
}

function confirmDiscard() {
  const editTarget = pendingEdit.value
  const action = pendingDiscardAction.value
  closeDiscard(action === 'leave')
  if (editTarget) applyEditResource(editTarget)
  else if (action === 'reset') resetForm()
  else if (action === 'reload') void load()
}

function handleBeforeUnload(event: BeforeUnloadEvent) {
  if (!activeAdmin.value || !dirtySections.value) return
  event.preventDefault()
  event.returnValue = '配置尚未保存。'
}

async function confirmDelete() {
  const resource = pendingDelete.value
  if (!resource || !canSave.value) return
  deleteError.value = ''
  saving.value = true
  try {
    if (resource.resourceVersion) await api.deleteResource(resource.id, resource.resourceVersion)
    else await api.deleteResource(resource.id)
    if (disposed || !activeAdmin.value) return
    if (editingId.value === resource.id) resetForm()
    if (configData.value) configData.value.resources = resources.value.filter((item) => item.id !== resource.id)
    pendingDelete.value = null
    success.value = '共享位置已删除。'
    await load(true)
  } catch (err) {
    deleteError.value = err instanceof ApiError ? err.message : '删除共享资源失败。'
  } finally {
    saving.value = false
  }
}

async function saveAccountPolicy() {
  if (!canSave.value || !accountDirty.value || !configData.value) return
  accountSaving.value = true
  accountError.value = ''
  accountSuccess.value = ''
  try {
    const saved = await api.updateAccountPolicy({ ...accountPolicy })
    configData.value.accounts = saved
    Object.assign(accountPolicy, saved)
    accountBaseline.value = JSON.stringify(accountPolicy)
    accountSuccess.value = '登录与注册设置已保存。'
  } catch (err) {
    accountError.value = err instanceof ApiError ? err.message : '保存失败，请重试。'
  } finally {
    accountSaving.value = false
  }
}

watch(() => form.type, (type) => {
  if (type === 'file') {
    form.allowDownload = !previouslyBlockedFile.value
    form.allowUpload = false
  }
}, { flush: 'sync' })
watch(() => form.id, () => { fieldErrors.id = '' })
watch(() => form.name, () => { fieldErrors.name = '' })
watch(() => form.accountAccess, () => { fieldErrors.access = '' }, { deep: true })
watch(() => [form.allowDownload, form.allowUpload], () => { fieldErrors.permissions = '' })

watch(policyDirty, (dirty) => { if (dirty) policySuccess.value = '' })
watch(accountDirty, (dirty) => { if (dirty) accountSuccess.value = '' })
watch(activeAdmin, (active) => { if (!active) closeDiscard() }, { flush: 'sync' })

onBeforeRouteLeave(() => {
  closeDiscard()
  if (!activeAdmin.value || !dirtySections.value) return true
  if (pickerOpen.value || pendingResource.value || pendingDelete.value || pendingUploadPolicy.value) return false
  pendingDiscardAction.value = 'leave'
  // 继续原导航，保留浏览器后退和 replace 语义，不给后续跳转留下免确认状态。
  return new Promise<boolean>((resolve) => { resolveLeave = resolve })
})

onMounted(() => {
  void load()
  window.addEventListener('beforeunload', handleBeforeUnload)
})
onBeforeUnmount(() => {
  disposed = true
  closeDiscard()
  window.removeEventListener('beforeunload', handleBeforeUnload)
})
</script>

<template>
  <section v-if="activeAdmin" class="page-stack config-page">
    <header class="page-header split">
      <h1>服务设置</h1>
      <div class="header-actions">
        <button class="ghost-btn" type="button" :disabled="busy" @click="requestReload"><AppIcon name="refresh" :size="17" />刷新</button>
        <button v-if="!resourceFormOpen && configData" class="primary-btn" type="button" :disabled="!canSave" @click="success = ''; resourceFormOpen = true; nextTick(() => nameInputRef?.focus())"><AppIcon name="plus" :size="18" />添加共享位置</button>
      </div>
    </header>

    <StateBlock :loading="loading && !lastSuccessfulAt" :error="!lastSuccessfulAt ? loadError : ''" retry-label="重新加载" @retry="load" />
    <div v-if="dataStale" class="alert info stale-alert" role="status">
      <span>刷新失败，当前显示的是 {{ lastSuccessfulAt?.toLocaleTimeString() }} 获取的旧配置。</span>
      <button class="ghost-btn" type="button" :disabled="busy" @click="requestReload">立即重试</button>
    </div>
    <div v-if="error" class="alert error" role="alert">{{ error }}</div>
    <div v-if="success" class="alert success" role="status" aria-live="polite">{{ success }}</div>
    <div v-if="configData && !configData.configWritable" class="alert error" role="alert">当前配置无法在线保存。请检查配置文件；若仍使用旧版配置，请先完成迁移。</div>

    <div v-if="configData && resourceFormOpen">
      <form ref="resourceFormRef" class="panel form-grid resource-form" :inert="saving || loading || !configData.configWritable" @submit.prevent="submitResource">
        <div class="form-title-row">
          <h2>{{ editing ? '编辑共享位置' : '添加共享位置' }}</h2>
          <span v-if="formDirty" class="pill" role="status">未保存</span>
          <button class="ghost-btn" type="button" @click="requestResetForm">取消</button>
        </div>
        <div class="resource-form-fields">
          <label>类型
            <GlassSelect v-model="form.type" :options="typeOptions" aria-label="选择资源类型" />
          </label>
          <label>显示名称
            <input ref="nameInputRef" v-model.trim="form.name" placeholder="例如 照片 或 使用说明" :aria-invalid="Boolean(fieldErrors.name)" aria-describedby="resource-name-error" />
            <small v-if="fieldErrors.name" id="resource-name-error" class="field-error">{{ fieldErrors.name }}</small>
          </label>
        </div>
        <label>服务器路径
          <div class="path-picker-line">
            <input ref="pathInputRef" v-model="form.path" placeholder="粘贴完整路径" :aria-invalid="Boolean(fieldErrors.path)" aria-describedby="resource-path-error" @input="onPathInput" @paste="onPathPaste" />
            <button class="ghost-btn" type="button" @click="pickerOpen = true">浏览</button>
          </div>
          <small v-if="fieldErrors.path" id="resource-path-error" class="field-error">{{ fieldErrors.path }}</small>
        </label>
        <details v-if="!editing" ref="advancedRef" class="disclosure">
          <summary>高级设置</summary>
          <label>共享标识（可选）
            <input ref="idInputRef" v-model.trim="form.id" placeholder="留空自动生成" :aria-invalid="Boolean(fieldErrors.id)" aria-describedby="resource-id-help resource-id-error" />
            <small id="resource-id-help">可用字母、数字、短横线和下划线。保存后无法修改。</small>
            <small v-if="fieldErrors.id" id="resource-id-error" class="field-error">{{ fieldErrors.id }}</small>
          </label>
        </details>
        <AccountAccessPicker :key="editingId ?? ''" v-model="form.accountAccess" :load-page="loadAccessPage" />
        <small v-if="fieldErrors.access" ref="accessErrorRef" class="field-error" role="alert" tabindex="-1">{{ fieldErrors.access }}</small>
        <div class="resource-form-footer">
        <fieldset ref="permissionGroupRef" class="permission-fieldset" tabindex="-1" :aria-invalid="Boolean(fieldErrors.permissions)" :aria-describedby="uploadOnly ? 'resource-upload-only-hint' : 'resource-permission-error'">
          <legend>访问权限</legend>
          <div class="permission-row">
          <label class="switch-line"><input v-model="form.allowDownload" type="checkbox" :disabled="form.type === 'file' && !previouslyBlockedFile" /> {{ form.type === 'file' ? '允许下载' : '允许浏览和下载' }}</label>
          <label class="switch-line"><input v-model="form.allowUpload" type="checkbox" :disabled="form.type === 'file'" /> 允许上传</label>
          </div>
          <small v-if="uploadOnly" id="resource-upload-only-hint" role="status">管理员仍可查看文件列表，但不能预览或下载文件。</small>
          <small v-if="fieldErrors.permissions" id="resource-permission-error" class="field-error">{{ fieldErrors.permissions }}</small>
        </fieldset>
        <button class="primary-btn" type="submit" :disabled="!canSave || (editing && !formDirty)">
          {{ saving ? '保存中…' : editing ? '保存修改' : '添加' }}
        </button>
        </div>
      </form>
    </div>

    <div v-if="configData" class="settings-sheet">
    <section class="settings-section">
    <div class="settings-label"><h2>共享位置<span class="count-badge">{{ resources.length }}</span></h2></div>
    <div class="settings-content">
    <section class="resource-register" aria-label="共享位置列表">
      <article v-for="(resource, index) in resources" :key="resource.id" class="config-card resource-card">
        <div class="config-icon" :data-type="resourceType(resource)" aria-hidden="true">
          <AppIcon :name="resourceType(resource) === 'file' ? 'file-cog' : 'folder-cog'" :size="28" />
        </div>
        <div class="resource-card-body">
          <div class="resource-head">
            <div :id="`resource-target-${index}`">
              <h2>{{ resource.name }}</h2>
              <p>{{ resource.root || resource.id }}</p>
            </div>
            <span class="pill" :class="resourceType(resource) === 'file' ? 'ok' : ''">{{ resourceTypeLabel(resource) }}</span>
          </div>
          <div class="pill-row">
            <span class="pill">{{ accountScope(resource.accountAccess) }}</span>
            <span class="pill" :class="resource.allowDownload !== false && resource.canDownload !== false ? 'ok' : 'muted'">{{ resource.allowDownload !== false && resource.canDownload !== false ? '可下载' : '禁止下载' }}</span>
            <span class="pill" :class="resource.allowUpload || resource.canUpload ? 'ok' : 'muted'">{{ resource.allowUpload || resource.canUpload ? '可上传' : '禁止上传' }}</span>
          </div>
          <div class="row-actions">
            <button class="mini-btn" type="button" :aria-describedby="`resource-target-${index}`" :disabled="!canSave" @click="requestEditResource(resource)">编辑</button>
            <button class="mini-btn danger" type="button" :aria-describedby="`resource-target-${index}`" :disabled="!canSave" @click="pendingDelete = resource; deleteError = ''">删除</button>
          </div>
        </div>
      </article>
    </section>
    <EmptyState v-if="configData && !loading && !loadError && !resources.length" title="还没有共享位置" />
    </div>
    </section>

    <section class="settings-section">
    <div class="settings-label"><h2>上传文件类型</h2></div>
    <section class="policy-panel settings-content upload-policy-editor">
      <div class="form-title-row">
        <div>
          <p v-if="uploadPolicy.allowedText.trim() || uploadPolicy.blockedText.trim()" class="muted-text">允许列表留空时，除禁止列表中的文件类型外均可上传。</p>
        </div>
        <button class="mini-btn" type="button" :disabled="loading || policySaving || !configData.configWritable" @click="uploadPolicy.allowedText = ''; uploadPolicy.blockedText = ''">清空</button>
      </div>
      <span v-if="policyDirty" class="pill" role="status">未保存</span>
      <div v-else-if="policySuccess" class="alert success" role="status">{{ policySuccess }}</div>
      <div v-if="policyError" class="alert error" role="alert">{{ policyError }}</div>
      <p v-if="!uploadPolicy.allowedText.trim() && !uploadPolicy.blockedText.trim()" class="alert info" role="status">两项均为空，保存后将不限制上传文件类型。</p>
      <div class="inline-fields">
        <label>允许的扩展名
          <textarea v-model="uploadPolicy.allowedText" :disabled="loading || policySaving || !configData.configWritable" rows="5" placeholder="例如：&#10;.pdf&#10;.zip&#10;.jpg" />
        </label>
        <label>禁止的扩展名
          <textarea v-model="uploadPolicy.blockedText" :disabled="loading || policySaving || !configData.configWritable" rows="5" placeholder="例如：&#10;.exe&#10;.sh&#10;.ps1" />
        </label>
      </div>
      <button class="primary-btn" type="button" :disabled="!canSave || !policyDirty" @click="submitUploadPolicy">
        {{ policySaving ? '保存中…' : '保存上传限制' }}
      </button>
    </section>
    </section>

    <section class="settings-section">
    <div class="settings-label"><h2 id="login-policy-heading">登录与注册</h2></div>
    <form class="policy-panel settings-content" aria-labelledby="login-policy-heading" @submit.prevent="saveAccountPolicy">
      <div class="settings-switches">
        <label class="switch-line">开放账号注册<input v-model="accountPolicy.registrationEnabled" class="ft-switch" type="checkbox" :disabled="loading || accountSaving || !configData.configWritable" /></label>
        <label class="switch-line">新注册账号需要管理员批准<input v-model="accountPolicy.registrationApprovalRequired" class="ft-switch" type="checkbox" :disabled="loading || accountSaving || !configData.configWritable" /></label>
        <label class="switch-line">允许使用动态验证码登录<input v-model="accountPolicy.totpEnabled" class="ft-switch" type="checkbox" :disabled="loading || accountSaving || !configData.configWritable" /></label>
      </div>
      <span v-if="accountDirty" class="pill" role="status">未保存</span>
      <div v-else-if="accountSuccess" class="alert success" role="status">{{ accountSuccess }}</div>
      <div v-if="accountError" class="alert error" role="alert">{{ accountError }}</div>
      <button class="primary-btn" type="submit" :disabled="!canSave || !accountDirty">{{ accountSaving ? '保存中…' : '保存登录设置' }}</button>
    </form>
    </section>

    <section class="settings-section settings-secondary">
      <div class="settings-label"><h2>高级</h2></div>
      <div class="settings-content">
        <details class="disclosure">
          <summary>传输与分享限制</summary>
          <div class="policy-grid">
            <div><span>单次上传</span><strong>{{ storage?.uploadMaxMB }} MiB</strong></div>
            <div><span>单个文件</span><strong>{{ storage?.uploadMaxFileMB }} MiB</strong></div>
            <div><span>单次文件数</span><strong>{{ storage?.uploadMaxFiles }}</strong></div>
            <div><span>分享默认有效期</span><strong>{{ Math.round((tokens?.defaultTTLSeconds || 0) / 60) }} 分钟</strong></div>
            <div><span>分享最长有效期</span><strong>{{ Math.round((tokens?.maxTTLSeconds || 0) / 3600) }} 小时</strong></div>
            <div><span>下载授权有效期</span><strong>{{ Math.round((downloads?.leaseTTLSeconds || 0) / 60) }} 分钟</strong></div>
            <div><span>内容校验范围</span><strong>{{ downloads?.contentHashMaxMB === 0 ? '全部文件' : `不大于 ${downloads?.contentHashMaxMB} MiB 的文件` }}</strong></div>
          </div>
        </details>
        <details class="disclosure"><summary>服务访问地址</summary><ServiceAddressesCard /></details>
      </div>
    </section>
    </div>

    <ServerFilePicker v-model:open="pickerOpen" :mode="form.type === 'file' ? 'file' : 'directory'" @confirm="handlePick" />

    <ConfirmDialog
      :open="discardDialogOpen"
      title="放弃未保存的修改？"
      :message="`${pendingEdit || pendingDiscardAction === 'reset' ? '共享位置' : dirtySections}有未保存的修改。`"
      :detail="pendingEdit ? `放弃后将编辑“${pendingEdit.name}” · ${pendingEdit.root || pendingEdit.id}` : pendingDiscardAction === 'leave' ? '离开设置页后，这些修改会丢失。' : pendingDiscardAction === 'reload' ? '刷新后将显示服务器上的设置。' : '放弃后将关闭当前表单。'"
      confirm-label="放弃修改"
      cancel-label="继续编辑"
      :danger="true"
      @confirm="confirmDiscard"
      @cancel="closeDiscard()"
    />

    <ConfirmDialog
      :open="Boolean(pendingResource)"
      :title="`修改共享位置“${pendingResource?.payload.name}”？`"
      :message="`保存后，此位置已有的分享链接和传输授权将失效，正在上传的任务将取消。${pendingResource?.payload.accountAccess?.mode === 'selected' ? '此位置不能创建公开链接。' : ''}`"
      :detail="pendingResource?.detail"
      confirm-label="确认保存"
      cancel-label="继续编辑"
      :danger="true"
      @confirm="pendingResource && saveResource(pendingResource.payload)"
      @cancel="pendingResource = null"
    />

    <ConfirmDialog
      :open="Boolean(pendingDelete)"
      title="删除此共享位置？"
      :message="`文件会保留。此位置将停止共享，已有的分享链接和传输授权将失效，正在上传的任务将取消。${pendingDelete?.id === editingId && formDirty ? '此位置未保存的修改也会丢失。' : ''}`"
      :detail="pendingDelete ? `${pendingDelete.name} · ${pendingDelete.root || pendingDelete.id}` : ''"
      :error="deleteError"
      :loading="saving"
      confirm-label="删除共享位置"
      @confirm="confirmDelete"
      @cancel="pendingDelete = null"
    />

    <ConfirmDialog
      :open="Boolean(pendingUploadPolicy)"
      title="清空禁止上传的文件类型？"
      :message="pendingUploadPolicy?.allowedExtensions.length ? '清空后，将仅按允许列表限制文件类型。' : '允许列表也为空，保存后上传文件将不受类型限制。'"
      :loading="policySaving"
      confirm-label="确认保存"
      @confirm="pendingUploadPolicy && saveUploadPolicy(pendingUploadPolicy)"
      @cancel="pendingUploadPolicy = null"
    />
  </section>
</template>
