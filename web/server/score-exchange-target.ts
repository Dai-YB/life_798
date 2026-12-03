import { parseWalletOwner } from './upstream-data.js'

export interface ScoreExchangeTarget {
  merchantId: string
  name: string
  source: 'wallet' | 'configured'
}

export class ScoreExchangeTargetError extends Error {
  constructor(message: string, readonly status = 502, readonly code = 'EXCHANGE_TARGET_UNAVAILABLE') {
    super(message)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Only a successful, empty wallet lookup may use the operator's merchant. */
export function resolveScoreExchangeTarget(response: unknown, configuration: { id?: string; name?: string }): ScoreExchangeTarget {
  if (!isRecord(response) || (response.code !== 0 && response.code !== '0')) {
    const message = isRecord(response) && typeof response.msg === 'string' ? response.msg : ''
    throw new ScoreExchangeTargetError(message || '钱包查询未成功，请稍后重试')
  }
  const wallet = parseWalletOwner(response)
  if (wallet?.eid) return { merchantId: wallet.eid, name: wallet.name || `商家 ${wallet.eid}`, source: 'wallet' }

  const data = response.data
  const empty = data == null || (isRecord(data) && data.aw == null && (data.eps == null || (Array.isArray(data.eps) && data.eps.length === 0)))
  if (!empty) throw new ScoreExchangeTargetError('未能确定唯一的兑换钱包，请核对官方钱包信息')

  const id = configuration.id?.trim() || '', name = configuration.name?.trim() || ''
  if (!id || !name) throw new ScoreExchangeTargetError('账号尚无钱包，请管理员配置积分兑换商家后重试', 409)
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id) || name.length > 128 || /[\r\n]/.test(name)) {
    throw new ScoreExchangeTargetError('积分兑换商家配置无效，请联系管理员', 409)
  }
  return { merchantId: id, name, source: 'configured' }
}

export function confirmScoreExchangeTarget(target: ScoreExchangeTarget, merchantId: string | undefined) {
  // Existing clients can still redeem to their existing wallet. The new empty-
  // wallet path must always follow an explicit preview and confirmation.
  if ((target.source === 'configured' || merchantId !== undefined) && merchantId !== target.merchantId) {
    throw new ScoreExchangeTargetError('请重新核对并确认兑换商家，本次尚未提交兑换', 409, 'EXCHANGE_TARGET_CHANGED')
  }
}
