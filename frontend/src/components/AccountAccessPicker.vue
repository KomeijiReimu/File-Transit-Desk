<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowReactive, useId, watch } from 'vue'
import type { AccountAccess } from '@/types'
import AppIcon from './AppIcon.vue'

interface Person {
  id: number
  accessKey?: string
  username: string
  displayName: string
  status: string
}

interface AccountPage {
  users: Person[]
  total: number
  page: number
  pageSize?: number
  hostGuestId?: number
}

const props = defineProps<{
  modelValue?: AccountAccess
  adminScopeExplained?: boolean
  loadPage: (page: number, signal: AbortSignal) => Promise<AccountPage>
}>()
const emit = defineEmits<{ 'update:modelValue': [value: AccountAccess] }>()
const group = useId()
const restricted = computed(() => props.modelValue?.mode === 'selected')
const selected = computed(() => new Set(props.modelValue?.members ?? []))
const pages = shallowReactive(new Map<number, Person[]>())
const guestId = ref<number>()
const page = ref(1)
const pageSize = ref(20)
const totalPages = ref(1)
const query = ref('')
const search = computed(() => query.value.trim().replace(/^@/, '').toLowerCase())
const loading = ref(false)
const failed = ref(false)
let request: AbortController | undefined

// The account directory is paginated. It supplies labels, never the source of
// truth for membership: even a reused numeric ID must not inherit access.
const directory = computed(() => {
  const users = new Map<string, Person>()
  let needsUpgrade = false
  for (const list of pages.values()) {
    for (const user of list) {
      if (user.id === guestId.value) continue
      if (user.accessKey?.trim()) users.set(user.accessKey, user)
      else if (user.status === 'active') needsUpgrade = true
    }
  }
  return { users, needsUpgrade }
})
const matches = computed(() => {
  const term = search.value
  return [...directory.value.users].filter(([, user]) => user.status === 'active' &&
    (!term || user.username.toLowerCase().includes(term) || user.displayName.toLowerCase().includes(term)))
})
const visible = computed(() => {
  if (search.value) return matches.value.slice((page.value - 1) * pageSize.value, page.value * pageSize.value)
  const keys = new Set(pages.get(page.value)?.map(user => user.accessKey))
  return matches.value.filter(([key]) => keys.has(key))
})
const morePages = computed(() => pages.size < totalPages.value)
const pageCount = computed(() => search.value ? Math.max(1, Math.ceil(matches.value.length / pageSize.value)) : totalPages.value)
const canAdvance = computed(() => page.value < pageCount.value)

function label(user: Person) {
  return user.displayName && user.displayName !== user.username ? `${user.displayName} (@${user.username})` : user.username
}

const chips = computed(() => [...selected.value].map((key, i) => {
  const user = directory.value.users.get(key)
  const unknown = morePages.value || failed.value || !pages.size
  const name = user ? label(user) : `${unknown ? '待核对账号' : '不可用账号'} ${i + 1}`
  return { key, name: user && user.status !== 'active' ? `${name}（不可用）` : name }
}))

function toggle(key: string) {
  if (!restricted.value) return
  const members = new Set(selected.value)
  if (!members.delete(key)) {
    if (directory.value.users.get(key)?.status !== 'active') return
    members.add(key)
  }
  emit('update:modelValue', { mode: 'selected', members: [...members] })
}

function stopLoading() {
  request?.abort()
  request = undefined
  loading.value = false
}

async function load(target: number) {
  stopLoading()
  if (!restricted.value) return
  const controller = new AbortController()
  request = controller
  const { signal } = controller
  loading.value = true
  failed.value = false
  page.value = target
  try {
    // Neither loader accepts a search term. Fetch missing pages in order only
    // until the next match is known, and keep earlier matches visible.
    for (let n = search.value ? 1 : target; n <= totalPages.value; n++) {
      if (search.value && matches.value.length > target * pageSize.value) break
      if (!pages.has(n)) {
        const result = await props.loadPage(n, signal)
        if (signal.aborted) return
        if (result.page !== n) throw new Error('Unexpected account page')
        guestId.value = result.hostGuestId ?? guestId.value
        pageSize.value = result.pageSize || 20
        totalPages.value = Math.max(1, Math.ceil(result.total / pageSize.value))
        pages.set(n, result.users)
      }
      if (!search.value) break
    }
    page.value = Math.min(target, pageCount.value)
  } catch {
    if (!signal.aborted) failed.value = true
  } finally {
    if (!signal.aborted) {
      loading.value = false
      request = undefined
    }
  }
}

watch(restricted, enabled => {
  if (enabled) void load(1)
  else {
    stopLoading()
    pages.clear()
    guestId.value = undefined
    totalPages.value = 1
    query.value = ''
  }
}, { immediate: true })
watch(search, () => { if (restricted.value) void load(1) })
onBeforeUnmount(stopLoading)
</script>

<template>
  <fieldset class="access-picker">
    <legend>访问范围</legend>
    <div class="scope-options">
      <label :class="{ chosen: !restricted }">
        <input type="radio" :name="group" value="all" :checked="!restricted" @change="emit('update:modelValue', { mode: 'all' })" />
        所有登录用户
      </label>
      <label :class="{ chosen: restricted }">
        <input type="radio" :name="group" value="selected" :checked="restricted" @change="emit('update:modelValue', { mode: 'selected', members: [] })" />
        指定账号
      </label>
    </div>
    <div v-if="restricted" class="directory">
      <small class="access-note"><AppIcon name="lock" :size="16" />{{ adminScopeExplained ? '' : '管理员也在访问范围内。' }}不能创建公开链接。</small>
      <small role="status">{{ chips.length ? `已选 ${chips.length} 个账号` : '请至少选择一个已启用的个人账号。' }}</small>
      <div v-if="chips.length" class="chips" role="group" aria-label="已选账号">
        <button v-for="chip in chips" :key="chip.key" type="button" :aria-label="`移除 ${chip.name}`" @click="toggle(chip.key)">
          <span>{{ chip.name }}</span><AppIcon name="close" :size="15" />
        </button>
      </div>
      <input v-model="query" type="search" aria-label="搜索个人账号" placeholder="搜索姓名或账号" autocomplete="off" @keydown.enter.prevent />
      <small v-if="directory.needsUpgrade">有些账号暂时不能选择。请先开启一次账号共享，再重新打开此列表。</small>
      <div v-if="failed" class="load-error" role="alert">
        <span>账号加载失败，已保留原选择。</span>
        <button type="button" @click="load(page)">重试</button>
      </div>
      <small v-else-if="loading" role="status">{{ search ? '正在查找账号…' : '正在加载账号…' }}</small>
      <small v-else-if="!visible.length && !directory.needsUpgrade">{{ search ? '没有匹配的个人账号。' : '本页没有可选的个人账号。' }}</small>
      <div v-if="visible.length" class="people" role="group" aria-label="可选账号">
        <label v-for="[key, user] in visible" :key="key" class="person" :class="{ chosen: selected.has(key) }">
          <input type="checkbox" :checked="selected.has(key)" @change="toggle(key)" />
          <span>{{ user.displayName || user.username }}<small v-if="user.displayName && user.displayName !== user.username">@{{ user.username }}</small></span>
        </label>
      </div>
      <div v-if="page > 1 || canAdvance" class="page-buttons">
        <button type="button" :disabled="page <= 1 || loading" @click="load(page - 1)">上一页</button>
        <small>{{ search ? `第 ${page} 页` : `${page} / ${pageCount}` }}</small>
        <button type="button" :disabled="!canAdvance || loading" @click="load(page + 1)">下一页</button>
      </div>
    </div>
  </fieldset>
</template>

<style scoped>
.access-picker {
  display: grid; grid-template-columns: minmax(0, 1fr); min-width: 0; padding: 0; margin: 0; border: none;
  color: var(--ft-ink); font-size: .93rem; overflow-wrap: anywhere;
}
legend { padding: 0; margin-bottom: 8px; font-weight: 620; }
.scope-options { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 4px; padding: 4px; border-radius: 16px; background: var(--ft-tint); max-width: 430px; }
.scope-options label {
  display: grid; position: relative; place-items: center; border-radius: 12px; min-height: 44px; text-align: center; padding: 4px;
  color: var(--ft-quiet); cursor: pointer; font-size: .9rem; font-weight: 600;
}
.access-picker .scope-options input { position: absolute; inset: 0; margin: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
.scope-options .chosen { color: var(--ft-brand); background: var(--ft-raised); box-shadow: 0 2px 9px rgb(var(--ft-shadow-ink) / .11), inset 0 1px 0 var(--ft-rim); }
.scope-options label:has(:focus-visible) { outline: 3px solid var(--ft-brand); }
.directory { display: grid; grid-template-columns: minmax(0, 1fr); gap: 9px; margin-top: 10px; }
.directory small { color: var(--ft-quiet); font-size: .84rem; line-height: 1.5; }
.access-note, .chips, .page-buttons, .load-error { display: flex; align-items: center; gap: 7px; }
.chips { flex-wrap: wrap; gap: 5px; }
.page-buttons, .load-error { justify-content: space-between; flex-wrap: wrap; }
.load-error { color: var(--ft-danger); font-size: .88rem; }
.directory button {
  display: inline-flex; align-items: center; justify-content: center; max-width: 100%; gap: 6px; min-height: 44px;
  padding: 5px 11px; border: 0; color: var(--ft-brand); font-weight: 580; font-size: .86rem; background: var(--ft-tint); border-radius: 12px;
}
.chips button span { min-width: 0; text-align: left; }
.directory input[type='search'] { min-width: 0; width: 100%; }
.people {
  display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 174px), 1fr)); gap: 4px;
  max-height: clamp(144px, 31dvh, 278px); overflow-y: auto; scrollbar-width: thin; padding: 4px;
  border: 1px solid var(--ft-line); border-radius: 16px; background: var(--ft-film);
}
.access-picker .people label.person {
  display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 10px; align-items: center; padding: 6px 10px;
  min-height: 46px; cursor: pointer; border-radius: 12px; font-size: .91rem;
}
.people .chosen { background: var(--ft-tint); }
.person small { display: block; }
@media (forced-colors: none) {
  .person input[type='checkbox'] { appearance: none; width: 20px; height: 20px; margin: 0; border-radius: 6px; border: 1.5px solid var(--ft-faint); background: var(--ft-raised); }
  .person input:checked { background: var(--ft-fill); border-color: transparent; }
  .person input:checked::after { content: ''; display: block; width: 10px; height: 6px; border: solid white; border-width: 0 0 2px 2px; transform: translate(3px, 4px) rotate(-45deg); }
}
@media (forced-colors: active) {
  .scope-options .chosen, .directory button { outline: 1px solid ButtonText; }
  .scope-options .chosen { outline: 2px solid Highlight; }
}
@media (hover: hover) { .directory button:enabled:hover, .person:hover { box-shadow: inset 0 0 0 1px var(--ft-brand); } }
@media (prefers-reduced-motion: no-preference) { .scope-options label, .person { transition: background-color .23s, box-shadow .23s; } }
</style>
