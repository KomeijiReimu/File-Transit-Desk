import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import ServerFilePicker from './ServerFilePicker.vue'

const picker = vi.hoisted(() => ({
  filePickerRoots: vi.fn(),
  filePickerList: vi.fn(),
  validateFilePickerSelection: vi.fn(),
}))

vi.mock('@/api', () => ({ api: picker, ApiError: Error }))

describe('ServerFilePicker', () => {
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
