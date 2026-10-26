import { describe, expect, it } from 'vitest'
import { isStrongAdminPassword } from '../server/security.js'

describe('管理员密码策略', () => {
  it('拒绝短密码、常见口令和包含管理员账号的密码', () => {
    expect(isStrongAdminPassword('Ab1!short', 'operator')).toBe(false)
    expect(isStrongAdminPassword('Password12345678!', 'operator')).toBe(false)
    expect(isStrongAdminPassword('Operator-2026-Safe!', 'operator')).toBe(false)
  })

  it('接受不含账号且字符类别充分的长密码', () => {
    expect(isStrongAdminPassword('River!Quartz-84-Lantern', 'water_ops')).toBe(true)
  })
})
