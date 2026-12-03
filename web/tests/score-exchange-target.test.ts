import { describe, expect, it } from 'vitest'
import { confirmScoreExchangeTarget, resolveScoreExchangeTarget } from '../server/score-exchange-target.js'
import { parseWalletOwner } from '../server/upstream-data.js'

const configured = { id: 'configured-campus', name: '已核实的校园商家' }
const wallet = { ep: { id: 'own-campus', name: '原钱包商家' }, owner: { id: 'own-user' }, total: 1.5, auth: false }

describe('积分兑换商家选择', () => {
  it('优先保留原钱包，不依赖免密签约状态或备用商家配置', () => {
    expect(resolveScoreExchangeTarget({ code: 0, data: { aw: wallet, eps: [wallet, { ep: { id: 'other' } }] } }, configured))
      .toEqual({ merchantId: 'own-campus', name: '原钱包商家', source: 'wallet' })
  })

  it('无当前钱包时支持唯一的 eps 钱包，并同步其真实余额', () => {
    const response = { code: 0, data: { aw: null, eps: [wallet] } }
    expect(resolveScoreExchangeTarget(response, configured)).toMatchObject({ merchantId: 'own-campus', source: 'wallet' })
    expect(parseWalletOwner(response)).toMatchObject({ total: 1.5, ownerId: 'own-user', auth: false })
  })

  it.each([{ code: 0 }, { code: '0', data: null }, { code: 0, data: {} }, { code: 0, data: { aw: null, eps: [] } }])('成功返回空钱包时使用明确配置的商家：%j', response => {
    expect(resolveScoreExchangeTarget(response, configured)).toEqual({ merchantId: configured.id, name: configured.name, source: 'configured' })
  })

  it.each([
    { code: -99, msg: '登录已过期' }, { code: -88, msg: '签约限制' }, {}, { code: null }, { code: false },
    { code: 0, data: [] }, { code: 0, data: '' }, { code: 0, data: { aw: {} } },
    { code: 0, data: { aw: false } }, { code: 0, data: { eps: {} } },
    { code: 0, data: { eps: [null] } }, { code: 0, data: { eps: [{ ep: {} }] } },
    { code: 0, data: { eps: [wallet, { ep: { id: 'other-campus' } }] } }
  ])('查询失败、响应异常或商家不唯一时不能使用备用商家：%j', response => {
    expect(() => resolveScoreExchangeTarget(response, configured)).toThrow()
  })

  it.each([{}, { id: 'campus' }, { name: '校园' }, { id: ' ', name: '校园' }, { id: '../campus', name: '校园' }, { id: 'campus', name: '校园\n其他' }])('配置不完整或无效时不猜测商家：%j', configuration => {
    expect(() => resolveScoreExchangeTarget({ code: 0 }, configuration)).toThrow()
  })

  it('保留上游明确的错误原因', () => {
    expect(() => resolveScoreExchangeTarget({ code: -88, msg: '上游要求签约' }, configured)).toThrow('上游要求签约')
  })

  it('仅旧钱包允许兼容未传商家参数的旧客户端，备用商家必须确认且匹配', () => {
    const existing = resolveScoreExchangeTarget({ code: 0, data: { aw: wallet } }, configured)
    const fallback = resolveScoreExchangeTarget({ code: 0 }, configured)
    expect(() => confirmScoreExchangeTarget(existing, undefined)).not.toThrow()
    expect(() => confirmScoreExchangeTarget(existing, configured.id)).toThrow()
    expect(() => confirmScoreExchangeTarget(fallback, undefined)).toThrow()
    expect(() => confirmScoreExchangeTarget(fallback, 'arbitrary-campus')).toThrow()
    expect(() => confirmScoreExchangeTarget(fallback, configured.id)).not.toThrow()
  })
})
