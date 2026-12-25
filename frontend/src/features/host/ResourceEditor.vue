<script setup lang="ts">
import { computed, ref } from 'vue'
import AppIcon from '@/components/AppIcon.vue'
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
const picking = ref(false)
const file = computed(() => type.value === 'file')
const simple = computed(() => props.mode === 'quick')
const fallbackName = computed(() => pathName(path.value.trim()))

function changeType(next: Resource['type']) {
  if (type.value === next) return
  type.value = next
  path.value = ''
  error.value = ''
}

async function pick() {
  if (picking.value) return
  picking.value = true
  error.value = ''
  try {
    const selected = await control.pick(type.value)
    if (selected.path) path.value = selected.path
  } catch (reason) {
    error.value = messageFor(reason)
  } finally {
    picking.value = false
  }
}

function apply() {
  if (props.blocked || picking.value) return
  const fullPath = path.value.trim()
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
            <input id="hd-path" v-model="path" data-initial-focus spellcheck="false" autocomplete="off" required placeholder="输入本机绝对路径" />
            <button class="hd-button" type="button" @click="pick">{{ picking ? '选择中…' : '浏览…' }}</button>
          </div>
          <button v-if="inbox && !file && path !== inbox" class="hd-inline" type="button" :title="inbox" @click="path = inbox; error = ''">使用默认收件箱</button>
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
      <p v-if="blocked || error" class="hd-error" role="alert">{{ blocked || error }}</p>
      <div class="hd-actions">
        <button class="hd-button" type="button" :disabled="picking" @click="emit('close')">取消</button>
        <button class="hd-primary" type="submit" :disabled="picking || !!blocked">{{ resource ? '应用更改' : '添加' }}</button>
      </div>
    </form>
  </HostDialog>
</template>
