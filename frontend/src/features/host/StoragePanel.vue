<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { control, messageFor, type StorageInfo } from './control'
import HostDialog from './HostDialog.vue'
import { isAbsolutePath } from './sharing'

const props = defineProps<{ storage: StorageInfo; pending: boolean; error: string }>()
const emit = defineEmits<{ save: [path: string, migrate: boolean]; close: []; quit: [] }>()
const choices = { portable: '程序所在目录', system: '系统数据目录', custom: '自定义位置' } as const
type Choice = keyof typeof choices
const first = !props.storage.root
const existing = first && props.storage.existing
const selected = ref<Choice>(existing ? 'system' : first && props.storage.portable ? 'portable' : 'custom')
const custom = ref('')
const target = computed(() => selected.value === 'custom' ? custom.value : props.storage[selected.value])
const source = props.storage.root || props.storage.system
const migrate = ref(false)
const copying = computed(() => !first || (existing && target.value !== source && migrate.value))
const picking = ref(false)
const problem = ref('')
const lifetime = new AbortController()
onBeforeUnmount(() => lifetime.abort())

async function pick() {
  if (picking.value || props.pending) return
  picking.value = true
  problem.value = ''
  try {
    const { path } = await control.pick('directory', lifetime.signal)
    if (path) custom.value = path
  } catch (e) { problem.value = messageFor(e) }
  finally { picking.value = false }
}
function submit() {
  if (picking.value || props.pending || props.storage.fixed) return
  if (!isAbsolutePath(target.value)) { problem.value = '请选择文件夹或输入完整路径。'; return }
  if (!first && target.value === source) { problem.value = '请选择另一个空文件夹。'; return }
  emit('save', target.value, copying.value)
}
</script>

<template>
  <HostDialog :title="first ? '选择数据位置' : '迁移数据'" :pending="pending || picking" :required="first" @close="emit('close')">
    <form class="hd-form" @submit.prevent="submit" @input="problem = ''">
      <p v-if="existing" class="hd-tip">发现原有数据。可沿用原目录，也可选择其他位置并决定是否迁移数据。</p>
      <p v-else-if="first" class="hd-tip">默认收件箱和应用设置将保存在这里。</p>
      <p v-else class="hd-tip">将数据复制到新的空文件夹，保留原目录：{{ source }}</p>
      <p v-if="storage.problem" class="hd-error" role="alert">{{ storage.problem }}</p>
      <fieldset :disabled="pending || picking || storage.fixed">
        <div class="hd-choices" role="radiogroup" aria-label="数据位置">
          <template v-for="(name, key) in choices" :key="key">
            <label v-if="key === 'custom' || (storage[key] && storage.root !== storage[key])" class="hd-choice">
              <input v-model="selected" type="radio" name="location" :value="key" :aria-label="name" />
              <span>{{ name }}<small v-if="key !== 'custom'">{{ storage[key] }}</small></span>
              <small v-if="existing && key === 'system'">使用原目录</small>
            </label>
          </template>
        </div>
        <div v-if="selected === 'custom'" class="hd-row">
          <textarea v-model="custom" aria-label="数据文件夹" rows="1" spellcheck="false" required placeholder="输入完整路径" />
          <button type="button" class="hd-button" @click="pick">浏览</button>
        </div>
        <label v-if="existing && target !== source" class="hd-toggle">迁移现有数据<input v-model="migrate" type="checkbox" /></label>
      </fieldset>
      <p v-if="problem || error" class="hd-error" role="alert">{{ problem || error }}</p>
      <div class="hd-actions">
        <button class="hd-button" type="button" :disabled="pending || picking" @click="first ? emit('quit') : emit('close')">{{ first ? '退出程序' : '取消' }}</button>
        <button class="hd-primary" :disabled="pending || picking || storage.fixed" type="submit">{{ pending ? '正在保存…' : first ? '继续' : '复制并迁移' }}</button>
      </div>
    </form>
  </HostDialog>
</template>
