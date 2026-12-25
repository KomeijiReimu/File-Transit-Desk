import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import UsersView from './UsersView.vue'

const users = vi.hoisted(() => vi.fn())
vi.mock('@/api', () => ({ api: { users }, ApiError: class extends Error {} }))
enableAutoUnmount(afterEach)

describe('用户管理', () => {
  it('根据已提交的账号或状态筛选条件显示空态，不跟随输入中的草稿', async () => {
    users.mockResolvedValue({ users: [], page: 1, total: 0 })
    const wrapper = mount(UsersView)
    await flushPromises()
    const query = wrapper.get('input[type="search"]')
    const search = async () => {
      await wrapper.get('.filter-bar').trigger('submit')
      await flushPromises()
    }
    expect(wrapper.text()).toContain('还没有用户')
    await query.setValue('小雨')
    expect(wrapper.text()).toContain('还没有用户')
    await search()
    expect(wrapper.text()).toContain('没有匹配的用户')
    await query.setValue('  ')
    expect(wrapper.text()).toContain('没有匹配的用户')
    await search()
    expect(wrapper.text()).toContain('还没有用户')
    await wrapper.get('[role="combobox"]').trigger('click')
    await wrapper.findAll('[role="option"]').find(option => option.text() === '待批准')!.trigger('click')
    expect(wrapper.text()).toContain('还没有用户')
    await search()
    expect(users).toHaveBeenLastCalledWith(expect.objectContaining({ query: '', status: 'pending' }))
    expect(wrapper.text()).toContain('没有匹配的用户')
  })

  it('各行的批准、启用、停用、重置密码和删除操作都描述实际账号', async () => {
    const accounts = ['pending', 'disabled', 'active'].map((status, index) => ({
      id: index + 1, username: `user-${index}`, displayName: '小雨', status,
    }))
    users.mockResolvedValueOnce({ users: accounts, page: 1, total: 3 })
    const wrapper = mount(UsersView)
    await flushPromises()
    const rows = wrapper.findAll('.users-table tbody tr')
    expect(rows).toHaveLength(3)
    rows.forEach((row, index) => {
      const actions = row.findAll('button')
      expect(actions.map(button => button.text())).toEqual([['批准', '启用', '停用'][index], '重置密码', '删除'])
      for (const action of actions) {
        expect(row.get(`#${action.attributes('aria-describedby')}`).text()).toBe(accounts[index].username)
      }
    })
  })
})
