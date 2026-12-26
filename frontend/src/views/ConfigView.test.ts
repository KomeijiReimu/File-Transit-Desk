import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { defineComponent, nextTick } from 'vue'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { authState } from '@/auth'
import { ApiError } from '@/api'
import type { SafeConfig } from '@/types'
import { isResourcePathText } from '@/utils/resourcePath'
import ConfigView from '@/views/ConfigView.vue'

const api = vi.hoisted(() => ({
  safeConfig: vi.fn(), updateAccountPolicy: vi.fn(), updateUploadPolicy: vi.fn(), updateResource: vi.fn(), createResource: vi.fn(),
  users: vi.fn(), deleteResource: vi.fn(),
}))
vi.mock('@/api', () => ({ api, ApiError: class extends Error {} }))
vi.mock('@/auth', async () => {
  const { reactive } = await import('vue')
  return { authState: reactive({}) }
})

enableAutoUnmount(afterEach)

const AccessPicker = defineComponent({
  name: 'AccountAccessPicker',
  props: ['modelValue', 'loadPage'],
  emits: ['update:modelValue'],
  template: '<div />',
})

function config(): SafeConfig {
  return {
    accounts: { registrationEnabled: false, registrationApprovalRequired: true, totpEnabled: false },
    resources: [{ id: 'photos', name: '照片', root: '/photos', canDownload: true, canUpload: false }],
    storage: { uploadMaxMB: 100, uploadMaxFileMB: 10, uploadMaxFiles: 10, allowedExtensions: [], blockedExtensions: ['.exe'] },
    tokens: { defaultTTLSeconds: 600, maxTTLSeconds: 3600, uploadMaxMB: 10 },
    downloads: { leaseTTLSeconds: 600, contentHashMaxMB: 100 },
    configWritable: true,
  }
}

async function openSettings(attachTo?: HTMLElement) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/config', component: ConfigView },
      { path: '/files', component: { template: '<div>文件</div>' } },
      { path: '/login', name: 'login', component: { template: '<div>登录</div>' } },
    ],
  })
  await router.push('/config')
  const wrapper = mount(RouterView, {
    attachTo,
    global: { plugins: [router], stubs: { ServiceAddressesCard: true, ServerFilePicker: true, AccountAccessPicker: AccessPicker } },
  })
  await flushPromises()
  const button = (text: string) => wrapper.findAll('button').find((item) => item.text() === text)!
  return { router, wrapper, button }
}

function dialog() {
  return document.querySelector<HTMLElement>('[role="dialog"]')!
}

async function answer(text: string) {
  const choice = Array.from(dialog().querySelectorAll('button')).find((item) => item.textContent?.trim() === text)
  expect(choice).toBeDefined()
  choice!.click()
  await flushPromises()
}

function warnsOnUnload() {
  const event = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(event)
  return event.defaultPrevented
}

beforeEach(() => {
  Object.assign(authState, { authenticated: true, status: 'authenticated', role: 'admin', user: { sessionBinding: 'admin-a' } })
  api.safeConfig.mockImplementation(async () => config())
})

describe('ConfigView', () => {
  it('上传类型校验明确指向允许列表或禁止列表，错误时不保存', async () => {
    const { wrapper, button } = await openSettings()
    const [allowed, blocked] = wrapper.findAll('.upload-policy-editor textarea')
    const save = button('保存上传限制')
    const message = () => wrapper.get('.upload-policy-editor [role="alert"]').text()
    await allowed.setValue('*')
    await save.trigger('click')
    expect(message()).toMatch(/允许列表.*禁止列表/)
    await allowed.setValue('EXE')
    await save.trigger('click')
    expect(message()).toMatch(/\.exe.*允许列表.*禁止列表/)
    await allowed.setValue('.jpg')
    await blocked.setValue('bad/ext')
    await save.trigger('click')
    expect(message()).toContain('禁止列表中的扩展名格式不正确')
    expect(api.updateUploadPolicy).not.toHaveBeenCalled()
  })

  it('同名共享位置的编辑和删除按钮分别关联名称与服务器路径', async () => {
    const data = config()
    data.resources.push({ id: 'photos2', name: '照片', root: '/other' })
    api.safeConfig.mockResolvedValueOnce(data)
    const { wrapper } = await openSettings()
    const cards = wrapper.findAll('.resource-card')
    expect(cards).toHaveLength(2)
    cards.forEach((card, index) => {
      const buttons = card.findAll('.row-actions button')
      expect(buttons.map(button => button.text())).toEqual(['编辑', '删除'])
      for (const button of buttons) {
        const target = card.get(`#${button.attributes('aria-describedby')}`)
        expect(target.get('h2').text()).toBe('照片')
        expect(target.get('p').text()).toBe(data.resources[index].root)
      }
    })
  })

  it('添加同名位置时保留空标识，不从所选文件名推断标识', async () => {
    const { wrapper, button } = await openSettings()
    await button('添加共享位置').trigger('click')
    expect(wrapper.get<HTMLDetailsElement>('.resource-form details').element.open).toBe(false)
    const picker = wrapper.getComponent({ name: 'ServerFilePicker' })
    const data = config()
    for (const dir of ['a', 'b']) {
      const root = `/${dir}/照片`
      picker.vm.$emit('confirm', { valid: true, type: 'directory', rootId: 'root', absolutePath: root })
      await nextTick()
      expect(wrapper.get<HTMLInputElement>('.resource-form details input').element.value).toBe('')
      const added = { id: `r-${dir}`, name: '照片', root }
      data.resources.push(added)
      api.createResource.mockResolvedValueOnce(added)
      api.safeConfig.mockResolvedValueOnce({ ...data, resources: [...data.resources] })
      await wrapper.get('.resource-form').trigger('submit')
      await flushPromises()
      expect(api.createResource).toHaveBeenLastCalledWith(expect.objectContaining({ id: '', name: '照片', path: root }))
      if (dir === 'a') await button('添加共享位置').trigger('click')
    }
    expect(wrapper.findAll('.resource-head p').map(item => item.text())).toEqual(['/photos', '/a/照片', '/b/照片'])
  })

  it('自定义标识无效时展开高级设置，定位到输入框', async () => {
    const { wrapper, button } = await openSettings(document.body)
    await button('添加共享位置').trigger('click')
    const input = wrapper.get<HTMLInputElement>('.resource-form details input')
    await input.setValue('not valid')
    await wrapper.get('.resource-form').trigger('submit')
    await flushPromises()
    expect(api.createResource).not.toHaveBeenCalled()
    expect(wrapper.get<HTMLDetailsElement>('.resource-form details').element.open).toBe(true)
    expect(document.activeElement).toBe(input.element)
  })

  it('仅收件的目录明确管理员仍能查看列表，关闭上传或允许浏览和下载时移除提示', async () => {
    const data = config()
    Object.assign(data.resources[0], { canDownload: false, canUpload: true })
    api.safeConfig.mockResolvedValueOnce(data)
    const { wrapper, button } = await openSettings()
    await button('编辑').trigger('click')
    const permissions = wrapper.get('.permission-fieldset')
    const [download, upload] = permissions.findAll<HTMLInputElement>('input')
    expect(permissions.attributes('aria-describedby')).toBe('resource-upload-only-hint')
    expect(permissions.get('#resource-upload-only-hint').text()).toBe('管理员仍可查看文件列表，但不能预览或下载文件。')
    await upload.setValue(false)
    expect(permissions.find('#resource-upload-only-hint').exists()).toBe(false)
    await upload.setValue(true)
    expect(permissions.find('#resource-upload-only-hint').exists()).toBe(true)
    await download.setValue(true)
    expect(permissions.find('#resource-upload-only-hint').exists()).toBe(false)
  })

  it('旧单文件改名和指定账号都不自动开放下载，主动开启才提示下载权限变化', async () => {
    const data = config()
    Object.assign(data.resources[0], { type: 'file', canDownload: false, allowDownload: false, resourceVersion: 'v1' })
    api.safeConfig.mockResolvedValueOnce(data)
    const { wrapper, button } = await openSettings(document.body)
    await button('编辑').trigger('click')
    const download = wrapper.get<HTMLInputElement>('.permission-row input')
    expect(wrapper.find('#resource-upload-only-hint').exists()).toBe(false)
    expect(download.element.checked).toBe(false)
    expect(warnsOnUnload()).toBe(false)
    await wrapper.get('input[aria-describedby="resource-name-error"]').setValue('登记表')
    api.updateResource.mockRejectedValueOnce(new ApiError('设置已被其他管理员修改', 409))
    await wrapper.get('.resource-form').trigger('submit')
    await flushPromises()
    expect(api.updateResource).toHaveBeenCalledWith('photos', expect.objectContaining({ allowDownload: false, allowUpload: false }))
    wrapper.getComponent(AccessPicker).vm.$emit('update:modelValue', { mode: 'selected', members: ['one'] })
    await nextTick()
    await wrapper.get('.resource-form').trigger('submit')
    await flushPromises()
    expect(dialog().textContent).not.toContain('允许下载')
    expect(dialog().textContent).toContain('访问范围：指定账号（1）和管理员')
    expect(dialog().textContent).toContain('不能创建公开链接')
    await answer('继续编辑')
    expect(download.element.checked).toBe(false)
    await download.setValue(true)
    await wrapper.get('.resource-form').trigger('submit')
    await flushPromises()
    expect(dialog().textContent).toContain('允许下载')
    await answer('继续编辑')
  })

  it('旧限制随原始版本和标识提交，改名不撤权；保存失败保留范围', async () => {
    const data = config()
    const accountAccess = { mode: 'selected' as const, members: ['one', 'two'] }
    Object.assign(data.resources[0], { accountAccess, resourceVersion: 'v1' })
    api.safeConfig.mockResolvedValueOnce(data)
    const { wrapper, button } = await openSettings()
    expect(wrapper.get('.resource-card').text()).toContain('指定账号（2）和管理员')
    await button('编辑').trigger('click')
    expect(wrapper.find('.resource-form details').exists()).toBe(false)
    const picker = wrapper.getComponent(AccessPicker)
    expect(picker.props('modelValue')).toEqual(accountAccess)
    const controller = new AbortController()
    await picker.props('loadPage')(3, controller.signal)
    expect(api.users).toHaveBeenCalledWith({ page: 3, pageSize: 20 }, controller.signal)
    await wrapper.get('input[aria-describedby="resource-name-error"]').setValue('重命名')
    api.updateResource.mockRejectedValueOnce(new ApiError('设置已被其他管理员修改', 409))
    await wrapper.get('.resource-form').trigger('submit')
    await flushPromises()
    expect(dialog()).toBeNull()
    expect(api.updateResource).toHaveBeenCalledWith('photos', expect.objectContaining({
      id: 'photos', name: '重命名', resourceVersion: 'v1', accountAccess,
    }))
    expect(picker.props('modelValue')).toEqual(accountAccess)
    expect(wrapper.text()).toContain('设置已被其他管理员修改')
    expect(warnsOnUnload()).toBe(true)
  })

  it('禁止空名单，撤销成员需确认，取消后仍保留草稿，改回所有人必须显式提交', async () => {
    const data = config()
    data.resources[0].accountAccess = { mode: 'selected', members: ['one', 'two'] }
    api.safeConfig.mockResolvedValueOnce(data)
    const { wrapper, button } = await openSettings(document.body)
    await button('编辑').trigger('click')
    const picker = wrapper.getComponent(AccessPicker)
    const submit = async () => {
      await wrapper.get('.resource-form').trigger('submit')
      await flushPromises()
    }
    picker.vm.$emit('update:modelValue', { mode: 'selected', members: [] })
    await nextTick()
    await submit()
    expect(wrapper.get('.resource-form [role="alert"]').text()).toContain('至少选择一个')
    expect(dialog()).toBeNull()
    expect(api.updateResource).not.toHaveBeenCalled()
    const selected = { mode: 'selected', members: ['two'] }
    picker.vm.$emit('update:modelValue', selected)
    await nextTick()
    await submit()
    expect(dialog().textContent).toContain('移除 1 个账号')
    expect(dialog().textContent).toContain('不能创建公开链接')
    expect(dialog().textContent).toContain('访问范围：指定账号（1）和管理员')
    expect(dialog().textContent).toContain('/photos')
    await answer('继续编辑')
    expect(api.updateResource).not.toHaveBeenCalled()
    expect(picker.props('modelValue')).toEqual(selected)
    expect(data.resources[0].accountAccess.members).toEqual(['one', 'two'])
    picker.vm.$emit('update:modelValue', { mode: 'all' })
    await nextTick()
    await submit()
    expect(dialog().textContent).toContain('所有登录用户')
    api.updateResource.mockResolvedValueOnce(config().resources[0])
    await answer('确认保存')
    expect(api.updateResource).toHaveBeenCalledWith('photos', expect.objectContaining({ accountAccess: { mode: 'all' } }))
    expect(warnsOnUnload()).toBe(false)
  })

  it('切换同名位置需确认放弃，重建选择器并清除旧成员和版本', async () => {
    const data = config()
    Object.assign(data.resources[0], { resourceVersion: 'v1', accountAccess: { mode: 'selected', members: ['one'] } })
    data.resources.push({ id: 'other', name: '照片', root: '/other' })
    api.safeConfig.mockResolvedValueOnce(data)
    const { wrapper } = await openSettings()
    const [first, second] = wrapper.findAll('.resource-card .row-actions button:first-child')
    await first.trigger('click')
    const previous = wrapper.getComponent(AccessPicker)
    previous.vm.$emit('update:modelValue', { mode: 'selected', members: ['two'] })
    await nextTick()
    expect(warnsOnUnload()).toBe(true)
    await second.trigger('click')
    expect(dialog().textContent).toContain('/other')
    await answer('放弃修改')
    const next = wrapper.getComponent(AccessPicker)
    expect(next.vm).not.toBe(previous.vm)
    expect(next.props('modelValue')).toEqual({ mode: 'all' })
    expect(warnsOnUnload()).toBe(false)
    await wrapper.get('input[aria-describedby="resource-name-error"]').setValue('副本')
    api.updateResource.mockResolvedValueOnce(data.resources[1])
    await wrapper.get('.resource-form').trigger('submit')
    await flushPromises()
    expect(api.updateResource).toHaveBeenCalledWith('other', expect.objectContaining({ id: 'other', accountAccess: { mode: 'all' } }))
    expect(api.updateResource.mock.calls[0][1].resourceVersion).toBeUndefined()
  })

  it.each(['v1', undefined])('删除时使用配置快照的版本 %s，失败保留编辑内容，成功后清空', async (resourceVersion) => {
    const data = config()
    data.resources[0].resourceVersion = resourceVersion
    data.resources[0].accountAccess = { mode: 'selected', members: ['one'] }
    api.safeConfig.mockResolvedValueOnce(data)
    const { wrapper, button } = await openSettings()
    await button('编辑').trigger('click')
    wrapper.getComponent(AccessPicker).vm.$emit('update:modelValue', { mode: 'all' })
    await button('删除').trigger('click')
    expect(dialog().textContent).toContain('/photos')
    expect(dialog().textContent).toContain('未保存的修改')
    api.deleteResource.mockRejectedValueOnce(new ApiError('删除失败', 409))
    await answer('删除共享位置')
    expect(api.deleteResource.mock.calls[0]).toEqual(resourceVersion ? ['photos', resourceVersion] : ['photos'])
    expect(dialog().textContent).toContain('删除失败')
    expect(warnsOnUnload()).toBe(true)
    api.deleteResource.mockResolvedValueOnce({ ok: true })
    api.safeConfig.mockResolvedValueOnce({ ...data, resources: [] })
    await answer('删除共享位置')
    expect(wrapper.find('.resource-form').exists()).toBe(false)
    expect(wrapper.find('.resource-card').exists()).toBe(false)
    expect(warnsOnUnload()).toBe(false)
    await button('添加共享位置').trigger('click')
    expect(wrapper.getComponent(AccessPicker).props('modelValue')).toEqual({ mode: 'all' })
  })

  it('切换身份后旧选择器不能再读取账号或提交修改', async () => {
    const { wrapper, button } = await openSettings()
    await button('编辑').trigger('click')
    const picker = wrapper.getComponent(AccessPicker)
    const read = picker.props('loadPage')
    picker.vm.$emit('update:modelValue', { mode: 'selected', members: ['one'] })
    await wrapper.get('.resource-form').trigger('submit')
    await flushPromises()
    expect(dialog()).toBeTruthy()
    authState.user!.sessionBinding = 'admin-b'
    await nextTick()
    expect(dialog()).toBeNull()
    await expect(read(1, new AbortController().signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(api.users).not.toHaveBeenCalled()
    expect(api.updateResource).not.toHaveBeenCalled()
  })

  it('checks path text without requiring a value or rejecting Unicode pairs', () => {
    expect(isResourcePathText('')).toBe(true)
    expect(isResourcePathText('/文件 夹/🗂️')).toBe(true)
    for (const [start, end] of [[0, 31], [127, 159]]) {
      for (let code = start; code <= end; code++) {
        expect(isResourcePathText(`/a${String.fromCharCode(code)}b`)).toBe(false)
      }
    }
    for (const char of ['\u2028', '\u2029', '\ufffd', '\ud800', '\udfff']) {
      expect(isResourcePathText(`/a${char}b`)).toBe(false)
    }
  })

  it('rejects invalid paths before creation and submits internal spaces and Unicode unchanged', async () => {
    const { wrapper, button } = await openSettings(document.body)
    await button('添加共享位置').trigger('click')
    await wrapper.get('input[aria-describedby="resource-id-help resource-id-error"]').setValue('other')
    await wrapper.get('input[aria-describedby="resource-name-error"]').setValue('资料')
    const path = wrapper.get<HTMLInputElement>('.path-picker-line input')
    for (const raw of [' /photos', '/photos ', '\u3000/photos', '/photos\u00a0', '/a\0b', '/a\tb', '/a\ufffdb', '/a\ud800b', '/a\udfffb']) {
      await path.setValue(raw)
      await wrapper.get('.resource-form').trigger('submit')
      await flushPromises()
      expect(api.createResource).not.toHaveBeenCalled()
      expect(path.element.value).toBe(raw)
      expect(path.attributes('aria-invalid')).toBe('true')
      expect(document.activeElement).toBe(path.element)
    }
    const valid = '/资料  归档/🗂️'
    api.createResource.mockResolvedValueOnce({ id: 'other', name: '资料', root: valid })
    await path.setValue(valid)
    await wrapper.get('.resource-form').trigger('submit')
    await flushPromises()
    expect(api.createResource).toHaveBeenCalledWith(expect.objectContaining({ path: valid }))
  })

  it('blocks multiline paste before the browser can join lines or resubmit the old path', async () => {
    const { wrapper, button } = await openSettings()
    await button('编辑').trigger('click')
    await wrapper.get('input[aria-describedby="resource-name-error"]').setValue('新名称')
    const path = wrapper.get<HTMLInputElement>('.path-picker-line input')
    const event = new Event('paste', { cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: { getData: () => '/pho\r\ntos' } })
    path.element.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    await wrapper.get('.resource-form').trigger('submit')
    await flushPromises()
    expect(api.updateResource).not.toHaveBeenCalled()
    expect(dialog()).toBeNull()
    expect(wrapper.get('#resource-path-error').text()).toContain('换行')
    await path.setValue('/照片 🗂️')
    await wrapper.get('.resource-form').trigger('submit')
    await flushPromises()
    expect(dialog().textContent).toContain('/photos → /照片 🗂️')
    await answer('继续编辑')
  })

  it('saves only the submitted section and keeps other drafts after a rename and reload', async () => {
    const { wrapper, button, router } = await openSettings()
    expect(warnsOnUnload()).toBe(false)
    expect(button('保存上传限制').element.disabled).toBe(true)
    await wrapper.get('textarea').setValue('PDF, .zip')
    await wrapper.get('.settings-switches input').setValue(true)
    await button('编辑').trigger('click')
    await wrapper.get('input[aria-describedby="resource-name-error"]').setValue('新名称')
    api.updateResource.mockResolvedValueOnce({ ...config().resources[0], name: '新名称' })
    await wrapper.get('.resource-form').trigger('submit')
    await flushPromises()
    expect(api.updateResource).toHaveBeenCalledWith('photos', expect.objectContaining({ name: '新名称' }))
    expect(api.safeConfig).toHaveBeenCalledTimes(2)
    expect(wrapper.get('textarea').element.value).toBe('PDF, .zip')
    expect(wrapper.get<HTMLInputElement>('.settings-switches input').element.checked).toBe(true)
    expect(api.updateAccountPolicy).not.toHaveBeenCalled()
    api.updateUploadPolicy.mockImplementationOnce(async (payload) => payload)
    await button('保存上传限制').trigger('click')
    await flushPromises()
    expect(api.updateUploadPolicy).toHaveBeenCalledWith({ allowedExtensions: ['.pdf', '.zip'], blockedExtensions: ['.exe'] })
    expect(wrapper.get('.upload-policy-editor').text()).toContain('上传限制已保存')
    expect(warnsOnUnload()).toBe(true)
    const leave = router.push('/files')
    await flushPromises()
    expect(dialog().textContent).toContain('登录与注册')
    expect(dialog().textContent).not.toContain('上传文件类型')
    await answer('继续编辑')
    await leave
    expect(router.currentRoute.value.path).toBe('/config')
    api.updateAccountPolicy.mockImplementationOnce(async (payload) => payload)
    await wrapper.get('form[aria-labelledby="login-policy-heading"]').trigger('submit')
    await flushPromises()
    expect(warnsOnUnload()).toBe(false)
    await router.push('/files')
    expect(router.currentRoute.value.path).toBe('/files')
  })

  it.each(['path', 'upload'])('confirms %s changes before writing and retains failed input', async (change) => {
    const { wrapper, button } = await openSettings()
    await button('编辑').trigger('click')
    const path = wrapper.get<HTMLInputElement>('.path-picker-line input')
    const upload = wrapper.findAll<HTMLInputElement>('.permission-row input')[1]
    if (change === 'path') await path.setValue('/private')
    else await upload.setValue(true)
    await wrapper.get('.resource-form').trigger('submit')
    await flushPromises()
    expect(api.updateResource).not.toHaveBeenCalled()
    expect(dialog().textContent).toContain(change === 'path' ? '/photos → /private' : '允许上传')
    expect(dialog().textContent).toContain('分享链接和传输授权将失效')
    await answer('继续编辑')
    expect(api.updateResource).not.toHaveBeenCalled()
    api.updateResource.mockRejectedValueOnce(new ApiError('无法保存共享位置', 400))
    await wrapper.get('.resource-form').trigger('submit')
    await flushPromises()
    await answer('确认保存')
    expect(api.updateResource).toHaveBeenCalledTimes(1)
    expect(wrapper.text()).toContain('无法保存共享位置')
    expect(path.element.value).toBe(change === 'path' ? '/private' : '/photos')
    expect(upload.element.checked).toBe(change === 'upload')
    expect(warnsOnUnload()).toBe(true)
  })

  it('keeps all drafts if an explicitly confirmed refresh fails', async () => {
    const { wrapper, button, router } = await openSettings()
    await button('编辑').trigger('click')
    await wrapper.get('.path-picker-line input').setValue('/new')
    await wrapper.get('textarea').setValue('.pdf')
    await wrapper.get('.settings-switches input').setValue(true)
    api.safeConfig.mockRejectedValueOnce(new Error('offline'))
    await button('刷新').trigger('click')
    expect(dialog().textContent).toContain('共享位置、上传文件类型、登录与注册')
    await answer('放弃修改')
    expect(wrapper.text()).toContain('刷新失败')
    expect(wrapper.get<HTMLInputElement>('.path-picker-line input').element.value).toBe('/new')
    expect(wrapper.get('textarea').element.value).toBe('.pdf')
    expect(wrapper.get<HTMLInputElement>('.settings-switches input').element.checked).toBe(true)
    const leave = router.replace('/files?dir=a')
    await flushPromises()
    await answer('放弃修改')
    await leave
    expect(router.currentRoute.value.fullPath).toBe('/files?dir=a')
    expect(warnsOnUnload()).toBe(false)
  })

  it('keeps upload and account errors local; clearing blocked types still needs confirmation', async () => {
    const { wrapper, button } = await openSettings()
    await button('清空').trigger('click')
    await button('保存上传限制').trigger('click')
    expect(api.updateUploadPolicy).not.toHaveBeenCalled()
    api.updateUploadPolicy.mockRejectedValueOnce(new ApiError('上传限制保存失败', 500))
    await answer('确认保存')
    expect(wrapper.findAll('textarea')[1].element.value).toBe('')
    expect(wrapper.get('.upload-policy-editor').text()).toContain('上传限制保存失败')
    await wrapper.get('.settings-switches input').setValue(true)
    api.updateAccountPolicy.mockRejectedValueOnce(new ApiError('登录设置保存失败', 500))
    const login = wrapper.get('form[aria-labelledby="login-policy-heading"]')
    await login.trigger('submit')
    await flushPromises()
    expect(login.text()).toContain('登录设置保存失败')
    expect(login.get<HTMLInputElement>('input').element.checked).toBe(true)
    expect(warnsOnUnload()).toBe(true)
  })

  it.each(['expired', 'demoted', 'replaced'])('does not block %s session navigation even with a leave dialog open', async (reason) => {
    const { wrapper, router } = await openSettings()
    await wrapper.get('textarea').setValue('.pdf')
    const first = router.push('/files')
    await flushPromises()
    expect(dialog()).toBeTruthy()
    if (reason === 'expired') authState.status = 'anonymous'
    if (reason === 'demoted') authState.role = 'user'
    if (reason === 'replaced') authState.user!.sessionBinding = 'admin-b'
    await nextTick()
    expect(dialog()).toBeNull()
    expect(warnsOnUnload()).toBe(false)
    const target = reason === 'expired' ? '/login?redirect=/config' : '/files'
    await Promise.all([first, router.replace(target)])
    expect(router.currentRoute.value.fullPath).toBe(target)
  })
})
