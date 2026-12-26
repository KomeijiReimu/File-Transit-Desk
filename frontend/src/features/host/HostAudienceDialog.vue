<script setup lang="ts">
import { computed, shallowRef } from 'vue'
import AccountAccessPicker from '@/components/AccountAccessPicker.vue'
import { accessChange, copyAccountAccess } from '@/features/settings/resource'
import type { AccountAccess } from '@/types'
import { formatBytes } from '@/utils'
import { control, type HostState, type Resource } from './control'
import HostDialog from './HostDialog.vue'
import { resourceNotice } from './sharing'

const props = defineProps<{
  state: HostState
  resource?: Resource
  files: File[]
  copied: boolean
  pending: boolean
  blocked: string
  stale: boolean
  problem: string
}>()
const emit = defineEmits<{ close: []; import: [access?: AccountAccess]; apply: [access: AccountAccess] }>()

const accountMode = props.state.settings.access === 'accounts'
const managementId = props.state.managementId
const resource = props.resource
const paused = !!resource?.disabled
const title = paused ? '更改访问范围' : resource ? '共享原文件' : '导入文件'
const loadPage = (page: number, signal: AbortSignal) => control.accounts(managementId, page, signal)
const access = shallowRef(copyAccountAccess(resource?.accountAccess))
const downloadScope = computed(() => access.value.mode === 'all' ? '默认允许所有登录用户下载' : '所选账号和管理员可下载')
const change = computed(() => {
  if (!paused) return ''
  if (resource?.accountAccess?.mode !== 'selected' && access.value.mode === 'selected') return '所选账号和管理员'
  return accessChange(resource?.accountAccess, access.value)
})
const disabled = computed(() => props.pending || !!props.blocked || props.stale)
const canApply = computed(() => !disabled.value && (!paused || !!change.value)
  && (access.value.mode === 'all' || !!access.value.members?.length))
const impact = computed(() => resourceNotice(props.state, false))

function select(value: AccountAccess) {
  if (!disabled.value) access.value = value
}

function confirm() {
  if (!canApply.value) return
  if (resource) emit('apply', access.value)
  else emit('import', accountMode ? access.value : undefined)
}
</script>

<template>
  <HostDialog :title="title" :pending="pending" @close="emit('close')">
    <template v-if="resource">
      <p tabindex="-1" data-initial-focus><strong>{{ resource.name }}</strong></p>
      <p class="hd-path">{{ resource.path }}</p>
      <p id="hd-original-hint">
        <template v-if="paused">保存不会恢复共享。恢复后仍沿用原来的上传和下载权限。</template>
        <template v-else>直接共享原文件，不另存副本。{{ downloadScope }}。</template>
      </p>
    </template>
    <template v-else>
      <ul class="hd-import-list"><li v-for="(file, i) in files" :key="i">{{ file.name }} <small>{{ formatBytes(file.size) }}</small></li></ul>
      <p v-if="copied">已创建的副本会保留，重试时无需重复复制。</p>
      <p v-else>在数据目录中保存 {{ files.length }} 个文件的副本，约占 {{ formatBytes(files.reduce((n, file) => n + file.size, 0)) }}。共享的是副本。</p>
      <p v-if="accountMode && !stale" class="hd-tip">{{ downloadScope }}本次导入的所有副本。</p>
    </template>
    <fieldset v-if="accountMode && !stale" :disabled="disabled">
      <AccountAccessPicker :model-value="access" :load-page="loadPage" @update:model-value="select" />
    </fieldset>
    <p v-if="change && !stale" class="hd-tip" role="status">访问范围：{{ change }}。</p>
    <p v-if="impact && !stale">{{ impact }}</p>
    <p v-if="problem || blocked" class="hd-error" role="alert">{{ problem || blocked }}</p>
    <div class="hd-actions">
      <button class="hd-button" type="button" :disabled="pending" data-initial-focus @click="emit('close')">取消</button>
      <button class="hd-primary" type="button" :disabled="!canApply" :aria-describedby="resource ? 'hd-original-hint' : undefined" @click="confirm">
        <template v-if="resource">{{ pending ? '正在保存…' : paused ? '应用' : '确认添加' }}</template>
        <template v-else>{{ pending ? '正在导入…' : !stale && (problem || copied) ? '重试导入' : '导入' }}</template>
      </button>
    </div>
  </HostDialog>
</template>
