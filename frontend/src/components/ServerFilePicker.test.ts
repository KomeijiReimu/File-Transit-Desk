import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import ServerFilePicker from './ServerFilePicker.vue'

const picker = vi.hoisted(() => ({
  filePickerRoots: vi.fn(),
  filePickerList: vi.fn(),
  resolveFilePickerAddress: vi.fn(),
  validateFilePickerSelection: vi.fn(),
}))

vi.mock('@/api', () => ({ api: picker, ApiError: Error }))

describe('ServerFilePicker', () => {
  const root = { id: 'root', name: 'Root', path: '/root', allowSelectDirs: true }

  async function openPicker(mode: 'directory' | 'file') {
    picker.filePickerRoots.mockResolvedValue([root])
    picker.filePickerList.mockResolvedValue({
      path: '/', sort: 'name', order: 'asc', items: [{ name: '旧文件', type: 'file', path: '/旧文件', selectable: true }],
    })
    const wrapper = mount(ServerFilePicker, {
      attachTo: document.body,
      props: { open: true, mode },
      global: { stubs: { teleport: true, GlassSelect: true } },
    })
    await flushPromises()
    return wrapper
  }

  it('does not resolve invalid text or allow selection of the previous directory', async () => {
    const wrapper = await openPicker('directory')
    try {
      const input = wrapper.get<HTMLInputElement>('#picker-address-input')
      for (const raw of [' /root', '/root ', '/root\u3000', '/a\0b', '/a\u0085b', '/a\ufffdb', '/a\ud800b', '/a\udfffb']) {
        await input.setValue(raw)
        await wrapper.get('.picker-address').trigger('submit')
        await flushPromises()
        expect(input.element.value).toBe(raw)
        expect(picker.resolveFilePickerAddress).not.toHaveBeenCalled()
        expect(document.activeElement).toBe(wrapper.get('#picker-address-error').element)
        expect(wrapper.get<HTMLButtonElement>('footer .primary-btn').element.disabled).toBe(true)
        await wrapper.get('footer .primary-btn').trigger('click')
        expect(picker.validateFilePickerSelection).not.toHaveBeenCalled()
      }
      const valid = '/root/资料  🗂️'
      picker.resolveFilePickerAddress.mockResolvedValueOnce({ root, path: '/资料  🗂️' })
      await input.setValue(valid)
      await wrapper.get('.picker-address').trigger('submit')
      await flushPromises()
      expect(picker.resolveFilePickerAddress).toHaveBeenCalledWith(valid)
    } finally {
      wrapper.unmount()
    }
  })

  it('rejects pasted line breaks and clears the previously selected file', async () => {
    const wrapper = await openPicker('file')
    try {
      const confirm = wrapper.get<HTMLButtonElement>('footer .primary-btn')
      await wrapper.get('.picker-name-value').trigger('click')
      expect(confirm.element.disabled).toBe(false)
      const event = new Event('paste', { cancelable: true })
      Object.defineProperty(event, 'clipboardData', { value: { getData: () => '/root/旧\n文件' } })
      wrapper.get('#picker-address-input').element.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(true)
      await wrapper.get('.picker-address').trigger('submit')
      await flushPromises()
      expect(wrapper.get('#picker-address-error').text()).toContain('换行')
      expect(picker.resolveFilePickerAddress).not.toHaveBeenCalled()
      expect(confirm.element.disabled).toBe(true)
      await confirm.trigger('click')
      expect(picker.validateFilePickerSelection).not.toHaveBeenCalled()
      expect(wrapper.emitted('confirm')).toBeUndefined()
    } finally {
      wrapper.unmount()
    }
  })

  it('never emits an invalid absolute path returned by the server', async () => {
    const wrapper = await openPicker('directory')
    try {
      picker.validateFilePickerSelection.mockResolvedValueOnce({ valid: true, absolutePath: '/root ' })
      await wrapper.get('footer .primary-btn').trigger('click')
      await flushPromises()
      expect(wrapper.emitted('confirm')).toBeUndefined()
      expect(wrapper.get('[role="alert"]').text()).toContain('空白')
    } finally {
      wrapper.unmount()
    }
  })

  it('allows selecting an empty directory returned as null by older servers', async () => {
    picker.filePickerRoots.mockResolvedValue([{ id: 'root', name: 'Root', path: '/root', allowSelectDirs: true }])
    picker.filePickerList.mockResolvedValue({ path: '/', sort: 'name', order: 'asc', totalKnown: true, total: 0, items: null })
    const selection = { valid: true, rootId: 'root', path: '/', type: 'directory', absolutePath: '/root' }
    picker.validateFilePickerSelection.mockResolvedValue(selection)
    const wrapper = mount(ServerFilePicker, {
      props: { open: true, mode: 'directory' },
      global: { stubs: { teleport: true, GlassSelect: true } },
    })
    try {
      await flushPromises()
      expect(wrapper.get('[role="table"]').attributes('aria-busy')).toBe('false')
      expect(wrapper.get('[role="table"]').text()).toContain('当前目录没有可显示的文件或文件夹')
      await wrapper.get('footer .primary-btn').trigger('click')
      await flushPromises()
      expect(picker.validateFilePickerSelection).toHaveBeenCalledWith('root', '/', 'directory')
      expect(wrapper.emitted('confirm')).toEqual([[selection]])
      expect(wrapper.emitted('update:open')).toEqual([[false]])
    } finally {
      wrapper.unmount()
    }
  })
})
