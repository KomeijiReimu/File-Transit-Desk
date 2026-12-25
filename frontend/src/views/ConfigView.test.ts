import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { authState } from '@/auth'
import { ApiError } from '@/api'
import type { SafeConfig } from '@/types'
import { isResourcePathText } from '@/utils/resourcePath'
import ConfigView from '@/views/ConfigView.vue'

const api = vi.hoisted(() => ({
  safeConfig: vi.fn(), updateAccountPolicy: vi.fn(), updateUploadPolicy: vi.fn(), updateResource: vi.fn(), createResource: vi.fn(),
}))
vi.mock('@/api', () => ({ api, ApiError: class extends Error {} }))
vi.mock('@/auth', async () => {
  const { reactive } = await import('vue')
  return { authState: reactive({}) }
})

enableAutoUnmount(afterEach)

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
    global: { plugins: [router], stubs: { ServiceAddressesCard: true, ServerFilePicker: true } },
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

  it('同名共享位置的编辑和删除按钮分别关联名称与资源 ID', async () => {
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
        expect(target.get('p').text()).toBe(data.resources[index].id)
      }
    })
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
