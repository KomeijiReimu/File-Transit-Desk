import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import type { AccountAccess } from '@/types'
import AccountAccessPicker from './AccountAccessPicker.vue'

type Loader = InstanceType<typeof AccountAccessPicker>['$props']['loadPage']
type Page = Awaited<ReturnType<Loader>>

const lin = { id: 1, username: 'lin', displayName: '林岚', accessKey: 'opaque-lin', status: 'active' }
const lu = { id: 2, username: 'lu', displayName: '陆程', accessKey: 'opaque-lu', status: 'active' }
const first: Page = { users: [lin], page: 1, total: 2, pageSize: 1 }
const second: Page = { users: [lu], page: 2, total: 2, pageSize: 1 }
const twoPages = async (page: number) => page === 1 ? first : second

function editor(loadPage: Loader, initial?: AccountAccess) {
  const model = ref(initial)
  const wrapper = mount(defineComponent({
    setup: () => () => h(AccountAccessPicker, {
      modelValue: model.value, loadPage,
      'onUpdate:modelValue': (value: AccountAccess) => { model.value = value },
    }),
  }))
  const picker = wrapper.getComponent(AccountAccessPicker)
  const button = (text: string) => picker.findAll('button').find(item => item.text() === text)!
  return { wrapper, picker, model, button }
}

describe('AccountAccessPicker', () => {
  it('does not query the directory in all mode, and only explicit changes emit a policy', async () => {
    const load = vi.fn(twoPages)
    const { wrapper, picker, model } = editor(load)
    expect(picker.get<HTMLInputElement>('input[value="all"]').element.checked).toBe(true)
    expect(picker.get('input[value="selected"]').element.closest('label')?.textContent?.trim()).toBe('指定账号')
    expect(load).not.toHaveBeenCalled()
    expect(picker.emitted('update:modelValue')).toBeUndefined()
    await picker.get('input[value="selected"]').setValue()
    await flushPromises()
    expect(model.value).toEqual({ mode: 'selected', members: [] })
    expect(load).toHaveBeenCalledTimes(1)
    expect(picker.text()).toContain('管理员也在访问范围内。不能创建公开链接。')
    await picker.get('input[type="checkbox"]').setValue(true)
    expect(picker.text()).toContain('已选 1 个账号')
    expect(model.value?.members).toEqual([lin.accessKey])
    await picker.get('input[value="all"]').setValue()
    expect(model.value).toEqual({ mode: 'all' })
    expect(picker.find('input[type="search"]').exists()).toBe(false)
    expect(load).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('keeps members across pages and search without exposing the key in markup', async () => {
    const initial: AccountAccess = { mode: 'selected', members: [lu.accessKey, 'old-member'] }
    const { wrapper, picker, button, model } = editor(twoPages, initial)
    await flushPromises()
    expect(picker.text()).toContain('待核对账号')
    await picker.get('input[type="checkbox"]').setValue(true)
    await button('下一页').trigger('click')
    await flushPromises()
    expect(picker.get<HTMLInputElement>('input[type="checkbox"]').element.checked).toBe(true)
    expect(picker.text()).toContain('不可用账号')
    expect(picker.html()).not.toMatch(/opaque-|old-member/)
    await picker.get('input[type="search"]').setValue('LIN')
    expect(picker.get('[aria-label="可选账号"]').text()).toContain('林岚')
    await picker.get('button[aria-label^="移除 陆程"]').trigger('click')
    expect(model.value).toEqual({ mode: 'selected', members: ['old-member', lin.accessKey] })
    await picker.get('button[aria-label^="移除 不可用账号"]').trigger('click')
    await picker.get('input[type="checkbox"]').setValue(false)
    expect(model.value).toEqual({ mode: 'selected', members: [] })
    expect(initial.members).toEqual([lu.accessKey, 'old-member'])
    wrapper.unmount()
  })

  it('searches beyond the current page and clears the filter without losing a selection', async () => {
    const load = vi.fn(twoPages)
    const { wrapper, picker, model } = editor(load, { mode: 'selected', members: [] })
    await flushPromises()
    await picker.get('input[type="search"]').setValue('陆程')
    await flushPromises()
    expect(load).toHaveBeenCalledTimes(2)
    expect(picker.get('[aria-label="可选账号"]').text()).toContain('陆程')
    await picker.get('input[type="checkbox"]').setValue(true)
    await picker.get('input[type="search"]').setValue('')
    expect(picker.get('[aria-label="可选账号"]').text()).toContain('林岚')
    expect(model.value?.members).toEqual([lu.accessKey])
    wrapper.unmount()
  })

  it('does not offer guests, inactive or unkeyed accounts and never substitutes a reused username', async () => {
    const users = [
      { ...lin, accessKey: 'replacement' },
      { ...lu, status: 'disabled' },
      { ...lin, id: 3, accessKey: 'pending', status: 'pending' },
      { ...lin, id: 4, accessKey: 'guest-key', username: 'guest' },
      { ...lin, id: 5, accessKey: undefined, username: 'legacy' },
      { ...lin, id: 6, accessKey: 'gone', status: 'deleted' },
    ]
    const members = [lin.accessKey, lu.accessKey, 'guest-key']
    const { wrapper, picker, model } = editor(async () => ({ users, hostGuestId: 4, page: 1, total: 6 }), { mode: 'selected', members })
    await flushPromises()
    expect(picker.findAll('input[type="checkbox"]')).toHaveLength(1)
    expect(picker.get<HTMLInputElement>('input[type="checkbox"]').element.checked).toBe(false)
    expect(picker.text()).toContain('开启一次账号共享')
    expect(picker.get('[aria-label="已选账号"]').text()).not.toContain('林岚')
    expect(picker.text()).toContain('陆程 (@lu)（不可用）')
    expect(picker.emitted('update:modelValue')).toBeUndefined()
    await picker.get('input[type="checkbox"]').setValue(true)
    expect(model.value?.members).toEqual([...members, 'replacement'])
    wrapper.unmount()
  })

  it('keeps the original restriction when a page fails and retries just that page', async () => {
    const load = vi.fn(twoPages).mockResolvedValueOnce(first).mockRejectedValueOnce(new Error('private detail'))
    const initial: AccountAccess = { mode: 'selected', members: [lu.accessKey] }
    const { wrapper, picker, button, model } = editor(load, initial)
    await flushPromises()
    await button('下一页').trigger('click')
    await flushPromises()
    expect(picker.get('[role="alert"]').text()).toContain('已保留原选择')
    expect(picker.html()).not.toContain('private detail')
    expect(model.value).toEqual(initial)
    await button('重试').trigger('click')
    await flushPromises()
    expect(load.mock.calls.map(([page]) => page)).toEqual([1, 2, 2])
    expect(picker.get<HTMLInputElement>('input[type="checkbox"]').element.checked).toBe(true)
    expect(picker.emitted('update:modelValue')).toBeUndefined()
    wrapper.unmount()
  })

  it('ignores late responses after a mode switch and cancels the current request on unmount', async () => {
    const signals: AbortSignal[] = []
    const responses: Array<(result: Page) => void> = []
    const { wrapper, picker } = editor((_page: number, signal: AbortSignal) => {
      signals.push(signal)
      return new Promise(resolve => responses.push(resolve))
    }, { mode: 'selected', members: [] })
    await picker.get('input[value="all"]').setValue()
    expect(signals[0].aborted).toBe(true)
    await picker.get('input[value="selected"]').setValue()
    responses[0](first)
    await flushPromises()
    expect(picker.text()).not.toContain('林岚')
    wrapper.unmount()
    expect(signals[1].aborted).toBe(true)
  })
})
