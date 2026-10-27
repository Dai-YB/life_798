import { describe, expect, it } from 'vitest'
import { isStrongAccessCode, isStrongAdminPassword } from '../server/security.js'
import { credentialGeneration, hashAccessCode, sessionTokenHash, verifyAccessCode } from '../server/crypto.js'

describe('管理员密码策略', () => {
  it('拒绝短密码、常见口令和包含管理员账号的密码', () => {
    expect(isStrongAdminPassword('Ab1!shrt', 'operator')).toBe(false)
    expect(isStrongAdminPassword('Password12345678!', 'operator')).toBe(false)
    expect(isStrongAdminPassword('Operator-2026-Safe!', 'operator')).toBe(false)
  })

  it('接受至少九位且不含账号或常见弱口令的密码', () => {
    expect(isStrongAdminPassword('ninechars', 'operator')).toBe(true)
    expect(isStrongAdminPassword('Dyb031106', 'operator')).toBe(true)
    expect(isStrongAdminPassword('River!Quartz-84-Lantern', 'water_ops')).toBe(true)
  })
})

describe('凭据与会话存储', () => {
  it('只保存带盐的账号口令哈希', () => {
    const first = hashAccessCode('River!Quartz-84-Lantern')
    const second = hashAccessCode('River!Quartz-84-Lantern')
    expect(first).not.toBe(second)
    expect(first).not.toContain('River')
    expect(verifyAccessCode('River!Quartz-84-Lantern', first)).toBe(true)
    expect(verifyAccessCode('wrong', first)).toBe(false)
    expect(verifyAccessCode('wrong', '')).toBe(false)
  })

  it('数据库会话键与凭据代次都是不可逆固定摘要', () => {
    expect(sessionTokenHash('raw-cookie-token')).toMatch(/^[a-f0-9]{64}$/)
    expect(sessionTokenHash('raw-cookie-token')).not.toContain('raw-cookie-token')
    expect(credentialGeneration('user', 'hash-a')).not.toBe(credentialGeneration('user', 'hash-b'))
  })
})

describe('用户访问口令策略', () => {
  it('生产口令拒绝演示弱口令并接受足够长的随机口令', () => {
    expect(isStrongAccessCode('life798')).toBe(false)
    expect(isStrongAccessCode('onlylowercasepassword')).toBe(false)
    expect(isStrongAccessCode('Water-Portal-84')).toBe(true)
  })

  it('要求大小写字母、数字和符号四类字符全部存在', () => {
    expect(isStrongAccessCode('water-portal-84')).toBe(false)
    expect(isStrongAccessCode('WATER-PORTAL-84')).toBe(false)
    expect(isStrongAccessCode('Water-Portal-XX')).toBe(false)
    expect(isStrongAccessCode('WaterPortal842')).toBe(false)
    expect(isStrongAccessCode('River!Quartz-84')).toBe(true)
  })
})
