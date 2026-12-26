<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import AppIcon from '@/components/AppIcon.vue'
import AccountAccessPicker from '@/components/AccountAccessPicker.vue'
import { accessChange, copyAccountAccess } from '@/features/settings/resource'
import { isResourcePathText } from '@/utils/resourcePath'
import HostDialog from './HostDialog.vue'
import { control, messageFor, SessionError, type HostState, type Resource } from './control'
import type { FolderDrop } from './folderDrop'
import { isAbsolutePath, pathName, resourceNotice } from './sharing'

const props = defineProps<{
  state: HostState
  resource?: Resource
  droppedFolder?: boolean
  folderDrop?: FolderDrop
  inbox: string
  blocked: string
  pending: boolean
  problem: string
}>()
const emit = defineEmits<{ close: []; apply: [value: Resource, dropId?: string] }>()
const type = ref<Resource['type']>(props.resource?.type ?? (props.droppedFolder ? 'directory' : 'file'))
const path = ref(props.resource?.path ?? '')
const name = ref(props.resource?.name ?? '')
const download = ref(props.resource?.allowDownload ?? true)
const upload = ref(props.resource?.allowUpload ?? false)
const accountAccess = ref(copyAccountAccess(props.resource?.accountAccess))
const accountMode = props.state.settings.access === 'accounts'
const managementId = props.state.managementId
const loadAccessPage = (page: number, signal: AbortSignal) => control.accounts(managementId, page, signal)
const changedAccess = computed(() => accountMode ? accessChange(props.resource?.accountAccess, accountAccess.value) : '')
const error = ref('')
const selectionError = ref('')
const picking = ref(false)
const file = computed(() => type.value === 'file')
const needsFolder = computed(() => props.droppedFolder && !file.value && !path.value)
const dropId = ref<string>()
const resolving = ref(false)
const folderHint = computed(() => {
  if (resolving.value) return '正在读取文件夹路径…'
  if (needsFolder.value) return '请点「浏览」选择原文件夹，或输入完整路径。'
  if (dropId.value) return '直接共享原文件夹，不另存副本。'
  return ''
})
const lifetime = new AbortController()
const lookup = new AbortController()
onBeforeUnmount(() => {
  lifetime.abort()
  lookup.abort()
})
const invalidPath = '路径首尾不能有空白，也不能包含换行或无效字符。请重新选择或输入。'
const pathError = computed(() => selectionError.value || (path.value && !isResourcePathText(path.value) ? invalidPath : ''))
const fallbackName = computed(() => pathError.value ? '' : pathName(path.value))
const blockedFile = props.resource?.type === 'file' && props.resource.allowDownload === false
const allowDownload = computed(() => (file.value && !blockedFile) || download.value)
const allowUpload = computed(() => !file.value && upload.value)
const uploadOnly = computed(() => accountMode && props.state.settings.access === 'accounts' && allowUpload.value && !allowDownload.value)
const impact = computed(() => {
  const original = props.resource
  const changed = original && !original.disabled && (original.path !== path.value || original.type !== type.value
    || original.allowDownload !== allowDownload.value || original.allowUpload !== allowUpload.value || changedAccess.value)
  return resourceNotice(props.state, !!changed && !changedAccess.value)
})

function stopLookup() {
  lookup.abort()
  resolving.value = false
}

function manualPath() {
  stopLookup()
  dropId.value = undefined
  selectionError.value = ''
}

function clearPath(problem = '') {
  manualPath()
  path.value = ''
  selectionError.value = problem
  error.value = ''
}

// The native lookup is optional, not a modal picker. Never replace a path the
// user started entering, even if they cleared it again before the reply.
async function resolveFolder(drop: FolderDrop) {
  resolving.value = true
  const timer = window.setTimeout(stopLookup, 2500)
  try {
    const reply = await control.droppedFolder(drop.id, lookup.signal)
    if (lookup.signal.aborted || props.folderDrop !== drop || props.blocked || props.pending || file.value || path.value) return
    if (managementId !== props.state.managementId || typeof reply.path !== 'string' || !isAbsolutePath(reply.path)
      || !/^[A-Za-z]:\\/.test(reply.path) || pathName(reply.path) !== drop.name) return
    path.value = reply.path
    dropId.value = drop.id
  } catch (reason) {
    if (!lookup.signal.aborted && reason instanceof SessionError) selectionError.value = messageFor(reason)
  } finally {
    window.clearTimeout(timer)
    resolving.value = false
  }
}

if (props.folderDrop && props.droppedFolder && !props.resource) {
  void resolveFolder(props.folderDrop)
  watch([() => props.blocked, () => props.state.managementId, () => props.state.settings.revision], stopLookup)
}

function selectPath(value: string) {
  if (!value) return clearPath('未选择路径，请重新选择或输入。')
  if (!isResourcePathText(value)) return clearPath(invalidPath)
  clearPath()
  path.value = value
}

function checkPaste(event: ClipboardEvent) {
  const inserted = event.clipboardData?.getData('text/plain')
  if (!inserted) return
  const field = event.currentTarget as HTMLTextAreaElement
  const next = field.value.slice(0, field.selectionStart) + inserted + field.value.slice(field.selectionEnd)
  if (!isResourcePathText(next)) {
    event.preventDefault()
    clearPath(invalidPath)
  }
}

function submitPath(event: KeyboardEvent) {
  if (event.isComposing) return
  event.preventDefault()
  const field = event.currentTarget as HTMLTextAreaElement
  field.form?.requestSubmit()
}

function changeType(next: Resource['type']) {
  if (type.value === next) return
  type.value = next
  clearPath()
}

async function pick() {
  if (picking.value) return
  picking.value = true
  clearPath()
  try {
    const selected = await control.pick(type.value, lifetime.signal)
    selectPath(selected.path)
  } catch (reason) {
    clearPath(messageFor(reason))
  } finally {
    picking.value = false
  }
}

function apply() {
  if (props.pending || props.blocked || picking.value || pathError.value) return
  const fullPath = path.value
  if (!isAbsolutePath(fullPath)) {
    error.value = '请选择本机文件或文件夹，或输入完整路径。'
    return
  }
  if (!allowDownload.value && !allowUpload.value) {
    error.value = file.value && blockedFile ? '此文件已禁止下载。要保持禁止下载，请取消编辑。' : '请至少选择一项权限。'
    return
  }
  if (accountMode && accountAccess.value.mode === 'selected' && !accountAccess.value.members?.length) {
    error.value = '请至少选择一个已启用的个人账号。'
    return
  }
  if (managementId !== props.state.managementId || accountMode !== (props.state.settings.access === 'accounts')) {
    error.value = '服务已更改，请关闭后重新打开。'
    return
  }
  emit('apply', {
    id: props.resource?.id ?? '', type: type.value, path: fullPath,
    name: name.value.trim() || fallbackName.value || fullPath, allowDownload: allowDownload.value, allowUpload: allowUpload.value,
    ...(props.resource?.disabled ? { disabled: true } : {}),
    ...(accountMode && (props.resource?.accountAccess || changedAccess.value) ? { accountAccess: copyAccountAccess(accountAccess.value) } : {}),
  }, dropId.value)
}
</script>

<template>
  <HostDialog :title="resource ? '编辑共享内容' : '添加共享内容'" :pending="picking || pending" @close="emit('close')">
    <form class="hd-form" @submit.prevent="apply" @input="error = ''">
      <fieldset :disabled="pending || picking || !!blocked">
        <div v-if="!resource" class="hd-segments" role="radiogroup" aria-label="共享类型">
          <label><input type="radio" name="kind" :checked="file" @change="changeType('file')" /><AppIcon name="file" />文件</label>
          <label><input type="radio" name="kind" :checked="!file" @change="changeType('directory')" /><AppIcon name="folder" />文件夹</label>
        </div>
        <div class="hd-field">
          <p v-if="folderHint" id="hd-folder-hint" class="hd-tip" role="status">{{ folderHint }}</p>
          <label for="hd-path">{{ file ? '文件路径' : '文件夹路径' }}</label>
          <div class="hd-row">
            <!-- Unlike input[type=text], a one-row textarea keeps line breaks visible to validation. -->
            <textarea id="hd-path" v-model="path" rows="1" :wrap="dropId ? 'soft' : 'off'" data-initial-focus spellcheck="false" autocomplete="off"
              autocapitalize="off" autocorrect="off" required placeholder="输入本机完整路径"
              :aria-invalid="!!pathError" :aria-describedby="pathError ? 'hd-editor-error' : folderHint ? 'hd-folder-hint' : file && !blockedFile ? 'hd-file-hint' : undefined"
              @input="manualPath" @compositionstart="stopLookup" @paste="checkPaste" @keydown.enter="submitPath" />
            <button class="hd-button" type="button" @click="pick">{{ picking ? '选择中…' : '浏览' }}</button>
          </div>
          <button v-if="inbox && !file && !droppedFolder && path !== inbox" class="hd-inline" type="button" :title="inbox" @click="selectPath(inbox); download = false; upload = true">使用默认收件箱</button>
        </div>
        <label>显示名称
          <input v-model="name" :placeholder="fallbackName || (file ? '默认使用文件名' : '默认使用文件夹名称')" autocomplete="off" />
        </label>
        <div v-if="!file" class="hd-permissions" role="group" aria-label="共享权限" :aria-describedby="uploadOnly ? 'hd-upload-only-hint' : undefined">
          <label><input v-model="download" type="checkbox" />允许浏览和下载</label>
          <label><input v-model="upload" type="checkbox" />允许上传</label>
        </div>
        <div v-else-if="blockedFile" class="hd-permissions">
          <label><input v-model="download" type="checkbox" />允许下载</label>
        </div>
        <p v-else id="hd-file-hint" class="hd-tip">直接共享所选文件供下载，不另存副本。</p>
        <small v-if="uploadOnly" id="hd-upload-only-hint" role="status">管理员仍可查看文件列表，但不能预览或下载文件。</small>
        <AccountAccessPicker v-if="accountMode && managementId === state.managementId" v-model="accountAccess" :load-page="loadAccessPage"
          :admin-scope-explained="!!resource && !!changedAccess && !blocked" />
      </fieldset>
      <p v-if="blocked || pathError || error || problem" id="hd-editor-error" class="hd-error" role="alert">{{ blocked || pathError || error || problem }}</p>
      <p v-if="impact && !blocked && !pathError" class="hd-tip" role="status">{{ impact }}</p>
      <p v-if="resource && changedAccess && !blocked" class="hd-tip" role="status">访问范围：{{ changedAccess }}。此位置已签发的上传和下载链接将失效。</p>
      <div class="hd-actions">
        <button class="hd-button" type="button" :disabled="picking || pending" @click="emit('close')">取消</button>
        <button class="hd-primary" type="submit" :disabled="pending || picking || !!blocked || !!pathError || needsFolder">{{ pending ? '正在保存…' : '应用' }}</button>
      </div>
    </form>
  </HostDialog>
</template>

<style scoped>
#hd-path { height: 44px; line-height: 24px; resize: none; overflow: hidden; }
#hd-path[wrap='soft'] { height: auto; field-sizing: content; overflow: auto; overflow-wrap: anywhere; }
</style>
