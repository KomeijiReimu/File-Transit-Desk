<script setup lang="ts">
import { computed, ref } from 'vue'
import AppIcon from '@/components/AppIcon.vue'
import { isResourcePathText } from '@/utils/resourcePath'
import HostDialog from './HostDialog.vue'
import { control, messageFor, type Mode, type Resource } from './control'
import { isAbsolutePath, pathName } from './sharing'

const props = defineProps<{
  resource?: Resource
  mode: Mode
  inbox: string
  blocked: string
}>()
const emit = defineEmits<{ close: []; apply: [value: Resource] }>()
const type = ref<Resource['type']>(props.resource?.type ?? 'directory')
const path = ref(props.resource?.path ?? '')
const name = ref(props.resource?.name ?? '')
const download = ref(props.resource?.allowDownload ?? true)
const upload = ref(props.resource?.allowUpload ?? false)
const error = ref('')
const selectionError = ref('')
const picking = ref(false)
const file = computed(() => type.value === 'file')
const simple = computed(() => props.mode === 'quick')
const invalidPath = '路径首尾不能有空白，也不能包含换行或无效字符。请重新选择或输入。'
const pathError = computed(() => selectionError.value || (path.value && !isResourcePathText(path.value) ? invalidPath : ''))
const fallbackName = computed(() => pathError.value ? '' : pathName(path.value))

function clearPath(problem = '') {
  path.value = ''
  selectionError.value = problem
  error.value = ''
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
    const selected = await control.pick(type.value)
    selectPath(selected.path)
  } catch (reason) {
    clearPath(messageFor(reason))
  } finally {
    picking.value = false
  }
}

function apply() {
  if (props.blocked || picking.value || pathError.value) return
  const fullPath = path.value
  if (!isAbsolutePath(fullPath)) {
    error.value = '请选择本机文件或目录，或输入绝对路径。'
    return
  }
  const allowDownload = file.value || (!simple.value && download.value)
  const allowUpload = !file.value && (simple.value || upload.value)
  if (!allowDownload && !allowUpload) {
    error.value = '请至少选择一项权限。'
    return
  }
  emit('apply', {
    id: props.resource?.id ?? '', type: type.value, path: fullPath,
    name: name.value.trim() || fallbackName.value || fullPath, allowDownload, allowUpload,
  })
}
</script>

<template>
  <HostDialog :title="resource ? '编辑共享内容' : '添加共享内容'" :pending="picking" @close="emit('close')">
    <form class="hd-form" @submit.prevent="apply" @input="error = ''">
      <fieldset :disabled="picking || !!blocked">
        <div v-if="!resource" class="hd-segments" role="group" aria-label="共享类型">
          <button type="button" :aria-pressed="!file" @click="changeType('directory')"><AppIcon name="folder" />目录</button>
          <button type="button" :aria-pressed="file" @click="changeType('file')"><AppIcon name="file" />单文件</button>
        </div>
        <div class="hd-field">
          <label for="hd-path">{{ file ? '文件路径' : '目录路径' }}</label>
          <div class="hd-row">
            <!-- Unlike input[type=text], a one-row textarea keeps line breaks visible to validation. -->
            <textarea id="hd-path" v-model="path" rows="1" wrap="off" data-initial-focus spellcheck="false" autocomplete="off"
              autocapitalize="off" autocorrect="off" required placeholder="输入本机绝对路径"
              :aria-invalid="!!pathError" :aria-describedby="pathError ? 'hd-editor-error' : undefined"
              @input="selectionError = ''" @paste="checkPaste" @keydown.enter="submitPath" />
            <button class="hd-button" type="button" @click="pick">{{ picking ? '选择中…' : '浏览…' }}</button>
          </div>
          <button v-if="inbox && !file && path !== inbox" class="hd-inline" type="button" :title="inbox" @click="selectPath(inbox)">使用默认收件箱</button>
        </div>
        <label>显示名称
          <input v-model="name" :placeholder="fallbackName || (file ? '默认使用文件名' : '默认使用目录名')" autocomplete="off" />
        </label>
        <div v-if="!simple && !file" class="hd-permissions" role="group" aria-label="共享权限">
          <label><input v-model="download" type="checkbox" />允许浏览和下载</label>
          <label><input v-model="upload" type="checkbox" />允许上传</label>
        </div>
        <p v-else class="hd-tip">
          {{ file ? '单文件仅供下载。' : '收件链接只允许上传，访客看不到目录里的文件。' }}
        </p>
      </fieldset>
      <p v-if="blocked || pathError || error" id="hd-editor-error" class="hd-error" role="alert">{{ blocked || pathError || error }}</p>
      <div class="hd-actions">
        <button class="hd-button" type="button" :disabled="picking" @click="emit('close')">取消</button>
        <button class="hd-primary" type="submit" :disabled="picking || !!blocked || !!pathError">{{ resource ? '应用更改' : '添加' }}</button>
      </div>
    </form>
  </HostDialog>
</template>

<style scoped>
#hd-path { height: 44px; line-height: 24px; resize: none; overflow: hidden; }
</style>
