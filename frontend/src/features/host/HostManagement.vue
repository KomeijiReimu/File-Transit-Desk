<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import AppIcon from '@/components/AppIcon.vue'
import FileGlyph from '@/features/files/FileGlyph.vue'
import { formatBytes, formatDate } from '@/utils'
import HostDialog from './HostDialog.vue'
import { control, messageFor, SessionError, type AccountList, type AccountRequest, type HostAccount,
  type HostActivity, type HostLink, type HostMessage, type HostState } from './control'

const names = { inbox: '收件箱', messages: '消息', activity: '近期访问', accounts: '账号', links: '链接' } as const
const props = defineProps<{ page: keyof typeof names; state: HostState; blocked: string }>()
const emit = defineEmits<{ close: []; settings: []; fail: [error: unknown] }>()
// Bind the entire open view to the original runtime. IDs can be reused across
// runtimes; never silently rebind a confirmation to a replacement session.
const managementId = props.state.managementId
const lifetime = new AbortController()
const { signal } = lifetime
const stale = computed(() => props.page !== 'inbox' && props.state.managementId !== managementId)
const needsAccounts = computed(() => props.page === 'accounts' && props.state.settings.access !== 'accounts')
const visitorMessages = computed(() => props.page === 'messages' && props.state.settings.access !== 'accounts')
const needsChat = computed(() => visitorMessages.value && !props.state.settings.visitorChat)
const needsStart = computed(() => props.page !== 'inbox' && props.page !== 'accounts' && !props.state.running)
const missingId = computed(() => props.page !== 'inbox' && !managementId)
const available = computed(() => !props.blocked && !stale.value && !missingId.value && !needsAccounts.value && !needsChat.value && !needsStart.value)
const inbox = shallowRef<Awaited<ReturnType<typeof control.inbox>>>()
const accounts = shallowRef<AccountList>()
const activity = shallowRef<HostActivity>()
const messages = shallowRef<HostMessage[]>()
const links = shallowRef<HostLink[]>()
const text = ref('')
const username = ref('')
const password = ref('')
const operation = ref<AccountRequest['action']>()
const account = shallowRef<HostAccount>()
const revoking = shallowRef<HostLink>()
const accountActions = { create: '新建账号', reset: '重置密码', enable: '启用账号', disable: '停用账号', delete: '删除账号' }
const status: Record<string, string> = { active: '正常', disabled: '已停用', pending: '待审批', deleted: '已删除' }
const problem = ref('')
const loading = ref(false)
const pending = ref(false)
let timer: number | undefined

function handleError(e: unknown) {
  if (signal.aborted) return
  if (e instanceof SessionError) emit('fail', e)
  else problem.value = messageFor(e)
}
function dismiss() {
  operation.value = undefined
  account.value = undefined
  revoking.value = undefined
  username.value = password.value = problem.value = ''
}
watch(stale, invalid => { if (invalid) dismiss() })
async function load(page = accounts.value?.page || 1) {
  if (!available.value || signal.aborted || loading.value || pending.value) return
  window.clearTimeout(timer)
  problem.value = ''
  loading.value = true
  try {
    switch (props.page) {
      case 'inbox': inbox.value = await control.inbox(signal); break
      case 'accounts': accounts.value = await control.accounts(managementId, page, signal); break
      case 'activity': activity.value = await control.activity(managementId, signal); break
      case 'messages': messages.value = (await control.messages(managementId, signal)).items || []; break
      case 'links': links.value = (await control.links(managementId, signal)).items || []; break
    }
  } catch (e) { handleError(e) }
  finally {
    loading.value = false
    if (!signal.aborted && available.value && props.page === 'messages' && !problem.value) timer = window.setTimeout(() => load(), document.hidden ? 15000 : 4000)
  }
}
function edit(action: AccountRequest['action'], target?: HostAccount) {
  dismiss()
  operation.value = action
  account.value = target
}
async function commit() {
  if (!available.value || signal.aborted || loading.value || pending.value) return
  pending.value = true
  problem.value = ''
  try {
    if (operation.value) {
      const action = operation.value
      const request: AccountRequest = { action }
      if (action === 'create') request.username = username.value.trim()
      else if (account.value) request.id = account.value.id
      else return
      if (action === 'create' || action === 'reset') request.password = password.value
      await control.account(managementId, request)
    } else if (revoking.value) await control.revoke(managementId, revoking.value.id)
    else if (props.page === 'messages' && text.value.trim()) {
      await control.message(managementId, text.value)
      text.value = ''
    } else if (props.page === 'inbox') { await control.reveal(); return }
    else return
    dismiss()
  } catch (e) { handleError(e); return }
  finally { pending.value = false }
  await load()
}
function resourceName(id: string) { return props.state.settings.resources.find(r => r.id === id)?.name || '原共享内容' }
onBeforeUnmount(() => { lifetime.abort(); window.clearTimeout(timer) })
void load()
</script>

<template>
  <HostDialog class="hd-management" :title="names[page]" :pending="pending" @close="emit('close')">
    <p v-if="blocked || stale" role="alert" class="hd-error">{{ blocked || '共享状态已更改，请关闭后重新打开。' }}</p>
    <div v-else-if="needsAccounts || needsChat" class="hd-empty">
      <AppIcon :name="needsChat ? 'message-circle' : 'users'" :size="30" />{{ needsChat ? '尚未允许访客发送消息。' : '选择「账号登录」后即可管理账号。' }}
      <button class="hd-button" type="button" @click="emit('settings')">设置访问方式</button>
    </div>
    <div v-else-if="needsStart" class="hd-empty"><AppIcon name="monitor" :size="30" />开启共享后可查看{{ names[page] }}。</div>
    <p v-else-if="missingId" role="alert" class="hd-error">暂时无法读取，请关闭后重新打开。</p>
    <template v-else>
      <div class="hd-row">
        <button class="hd-inline" type="button" :disabled="loading || pending" @click="load()"><AppIcon name="refresh" :size="16" />{{ loading ? '正在刷新…' : '刷新' }}</button>
        <button v-if="page === 'inbox'" class="hd-button" type="button" :disabled="pending || loading" @click="commit">打开收件箱文件夹</button>
        <button v-if="page === 'accounts'" class="hd-primary" type="button" :disabled="pending || loading" @click="edit('create')">新建账号</button>
      </div>
      <p v-if="problem && !operation && !revoking" role="alert" class="hd-error">{{ problem }}</p>
      <template v-if="inbox">
        <p class="hd-path">{{ inbox.path }}</p>
        <ul v-if="inbox.items?.length" class="hd-records">
          <li v-for="entry in inbox.items" :key="entry.name">
            <FileGlyph :name="entry.name" /><div><strong>{{ entry.name }}</strong><small>{{ formatBytes(entry.size) }} · {{ formatDate(entry.modifiedAt) }}</small></div>
          </li>
        </ul>
        <p v-else class="hd-empty">还没有收到文件</p>
        <small v-if="inbox.truncated">更多文件请在收件箱文件夹中查看。</small>
      </template>
      <template v-if="accounts">
        <ul v-if="accounts.users?.length" class="hd-records">
          <li v-for="user in accounts.users" :key="user.id">
            <div><strong :id="`hd-account-${user.id}`">{{ user.username }}</strong><small>{{ status[user.status] || user.status }}</small></div>
            <small v-if="user.id === accounts.hostGuestId">在访问方式中管理</small>
            <div v-else-if="user.status !== 'deleted'" class="hd-actions">
              <button type="button" class="hd-inline" :aria-describedby="`hd-account-${user.id}`" @click="edit(user.status === 'active' ? 'disable' : 'enable', user)">{{ user.status === 'active' ? '停用' : user.status === 'pending' ? '批准' : '启用' }}</button>
              <button type="button" class="hd-inline" :aria-describedby="`hd-account-${user.id}`" @click="edit('reset', user)">重置密码</button>
              <button type="button" class="hd-inline hd-cancel" :aria-describedby="`hd-account-${user.id}`" @click="edit('delete', user)">删除</button>
            </div>
          </li>
        </ul>
        <p v-else class="hd-empty">暂无普通账号</p>
        <div v-if="accounts.page > 1 || accounts.total > 20" class="hd-row">
          <button class="hd-inline" type="button" :disabled="accounts.page <= 1 || loading" @click="load(accounts.page - 1)">上一页</button>
          <small>第 {{ accounts.page }} 页</small>
          <button class="hd-inline" type="button" :disabled="accounts.page * 20 >= accounts.total || loading" @click="load(accounts.page + 1)">下一页</button>
        </div>
      </template>
      <template v-if="activity">
        <h3>当前会话</h3>
        <ul v-if="activity.sessions?.length" class="hd-records">
          <li v-for="(session, index) in activity.sessions" :key="index">
            <div><strong>{{ session.name || '访客' }}</strong><small>最近访问 {{ formatDate(session.lastSeenAt) }}</small></div>
          </li>
        </ul>
        <p v-else class="hd-tip">暂无会话</p>
        <h3>访问记录</h3>
        <ul v-if="activity.events?.length" class="hd-records">
          <li v-for="(event, index) in activity.events" :key="index"><div>{{ event.detail || event.action }}<small>{{ formatDate(event.createdAt) }}</small></div></li>
        </ul>
        <p v-else class="hd-tip">暂无访问记录</p>
      </template>
      <template v-if="page === 'messages'">
        <p v-if="visitorMessages" class="hd-tip">本次共享的所有访客都能看到消息。停止或重启共享后，消息会清空。</p>
        <ul v-if="messages?.length" class="hd-records hd-messages">
          <li v-for="message in messages" :key="message.id" :class="{ 'is-mine': message.mine }"><div><small>{{ message.author }} · {{ formatDate(message.createdAt) }}</small><p>{{ message.body }}</p></div></li>
        </ul>
        <p v-else-if="messages" class="hd-empty">还没有消息</p>
        <form class="hd-row hd-compose" @submit.prevent="commit">
          <textarea v-model="text" rows="2" required aria-label="消息内容" placeholder="输入消息" :disabled="pending" />
          <button type="submit" class="hd-primary" :disabled="pending || loading || !text.trim()"><AppIcon name="send" :size="17" />发送</button>
        </form>
      </template>
      <template v-if="links">
        <ul v-if="links.length" class="hd-records">
          <li v-for="link in links" :key="link.id">
            <div><strong>{{ resourceName(link.dirId) }} · {{ link.type === 'upload' ? '收件' : '下载' }}</strong>
              <small>已使用 {{ link.uses }}{{ link.maxUses ? ` / ${link.maxUses}` : '' }} 次 · {{ formatDate(link.expiresAt) }} 到期</small></div>
            <button v-if="link.valid" class="hd-inline hd-cancel" type="button" @click="revoking = link">撤销链接</button><small v-else>已失效</small>
          </li>
        </ul>
        <p v-else class="hd-empty">暂无临时链接</p>
      </template>
    </template>
    <HostDialog v-if="operation || revoking" :title="operation ? accountActions[operation] : '撤销链接？'" :pending="pending" @close="dismiss">
      <form class="hd-form" @submit.prevent="commit">
        <label v-if="operation === 'create'">账号<input v-model="username" required spellcheck="false" autocomplete="off" data-initial-focus /></label>
        <p v-else-if="account">账号：{{ account.username }}</p>
        <label v-if="operation === 'create' || operation === 'reset'">密码<input v-model="password" type="password" autocomplete="new-password" required /></label>
        <p v-if="operation === 'delete'">删除后无法恢复。该账号会退出登录，已开始的传输可继续。</p>
        <p v-else-if="operation === 'disable' || operation === 'reset'">该账号会退出登录，已开始的传输可继续。</p>
        <p v-if="revoking">原链接将无法继续用于{{ revoking.type === 'upload' ? '上传' : '下载' }}「{{ resourceName(revoking.dirId) }}」。</p>
        <p v-if="problem || blocked" role="alert" class="hd-error">{{ problem || blocked }}</p>
        <div class="hd-actions">
          <button type="button" class="hd-button" :disabled="pending" @click="dismiss">取消</button>
          <button class="hd-primary" :class="{ 'hd-stop': revoking || operation === 'delete' }" type="submit" :disabled="pending || loading || !available">{{ operation ? accountActions[operation] : '确认撤销' }}</button>
        </div>
      </form>
    </HostDialog>
  </HostDialog>
</template>
