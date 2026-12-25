import { afterEach, describe, expect, it, vi } from 'vitest'

const account = {
  id: 7,
  uid: 'uid-abcdefgh12345678',
  userToken: 'user-token-12345678',
  appToken: 'app-token-12345678'
} as any

describe('3.1.11 upstream request contracts', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it('sends login, device, wallet, bill and exchange requests with exact protocol headers and payloads', async () => {
    vi.stubEnv('API_GATEWAY', 'https://contract.invalid/api/v1')
    vi.stubEnv('DEMO_MODE', 'false')
    vi.stubEnv('UPSTREAM_PROTOCOL', 'latest')
    vi.stubEnv('UPSTREAM_VERSION', '3.1.9')
    const calls: Array<{ url: URL; init?: RequestInit }> = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      calls.push({ url, init })
      if (url.pathname.endsWith('/captcha/')) {
        return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } })
      }
      return Response.json(url.pathname.endsWith('/acc/view-info')
        ? { code: 0, data: { id: account.uid } }
        : { code: 0 })
    }))
    const { upstream } = await import('../server/upstream.js')

    await upstream.captcha('captcha-key')
    await upstream.sendSms('13800000000', 'graph-code', 'captcha-key')
    await upstream.login('13800000000', '123456', true)
    await upstream.sendScore(account, 'TASK_A', 5, true)
    await upstream.startWater(account, '460088696945')
    await upstream.startWater(account, '460088696945', 21)
    await upstream.stopWater(account, '460088696945')
    await upstream.wallet(account)
    await upstream.bills(account, 0, 50, 3)
    await upstream.billDetail(account, 'bill/one')
    await upstream.exchangeScore(account, 'wallet-1', 300)
    await upstream.deviceStatus(account, '460088696945')
    await upstream.resolveQrDevice(account, 'qr fixture')

    const header = (call: typeof calls[number], name: string) => new Headers(call.init?.headers).get(name)
    for (const call of calls) {
      expect(header(call, 'ApplicationType')).toBe('1,1')
      expect(header(call, 'VersionCode')).toBe('3.1.11')
      expect(header(call, 'User-Agent')).toBe('Android_ilife798_3.1.11')
    }
    const sms = calls.find(call => call.url.pathname.endsWith('/acc/login/code'))!
    expect(JSON.parse(String(sms.init?.body))).toEqual({ un: '13800000000', authCode: 'graph-code', s: 'captcha-key' })
    const captcha = calls.find(call => call.url.pathname.endsWith('/captcha/'))!
    expect(header(captcha, 'ApplicationType')).toBe('1,1')
    expect(header(captcha, 'VersionCode')).toBe('3.1.11')
    expect(header(captcha, 'User-Agent')).toBe('Android_ilife798_3.1.11')
    const login = calls.find(call => call.url.pathname.endsWith('/acc/login'))!
    expect(login.url.searchParams.get('sign')).toMatch(/^[a-f0-9]{32}$/)
    expect(JSON.parse(String(login.init?.body))).toEqual({ authCode: '123456', un: '13800000000' })
    const score = calls.find(call => call.url.pathname.endsWith('/acc/score/score-send'))!
    expect(score.url.searchParams.get('sign')).toMatch(/^[a-f0-9]{32}$/)
    expect(score.url.searchParams.get('s')).toBe('1')
    expect(JSON.parse(String(score.init?.body))).toEqual({ adId: 'TASK_A', type: 101, addScore: 5, addScoreType: 2 })

    const start = calls.find(call => call.url.pathname.endsWith('/dev/start'))!
    expect(start.url.searchParams.get('did')).toBe('460088696945')
    expect(start.url.searchParams.get('upgrade')).toBe('true')
    expect(start.url.searchParams.get('ptype')).toBe('91')
    expect(start.url.searchParams.get('rcp')).toBe('false')
    expect(start.url.searchParams.get('cnt')).toBe('1')
    expect([...start.url.searchParams.keys()].sort()).toEqual(['cnt', 'did', 'ptype', 'rcp', 'sign', 'upgrade'])
    expect(start.url.searchParams.get('sign')).toMatch(/^[a-f0-9]{32}$/)
    const fallback = calls.find(call => call.url.pathname.endsWith('/dev/start') && call.url.searchParams.get('ptype') === '21')!
    expect(header(fallback, 'Authorization')).toBe(account.appToken)
    expect(Object.fromEntries(fallback.url.searchParams)).toEqual({
      did: '460088696945', upgrade: 'true', ptype: '21', rcp: 'false', cnt: '1', sign: expect.stringMatching(/^[a-f0-9]{32}$/)
    })
    const stop = calls.find(call => call.url.pathname.endsWith('/dev/end'))!
    expect(stop.url.searchParams.get('did')).toBe('460088696945')
    expect(stop.url.searchParams.get('rcp')).toBe('false')
    expect(stop.url.searchParams.get('sign')).toMatch(/^[a-f0-9]{32}$/)
    expect(header(start, 'Authorization')).toBe(account.appToken)
    expect(header(stop, 'Authorization')).toBe(account.appToken)

    const wallet = calls.find(call => call.url.pathname.endsWith('/acc/wallet/owner'))!
    expect(wallet.url.search).toBe('?all=true')
    expect(header(wallet, 'Authorization')).toBe(account.appToken)
    const bills = calls.find(call => call.url.pathname.endsWith('/bill/lst-owner'))!
    expect([...bills.url.searchParams.entries()]).toEqual([
      ['page', '0'], ['size', '50'], ['hasCount', 'true'], ['status', '3']
    ])
    const detail = calls.find(call => call.url.pathname.endsWith('/bill/view-full'))!
    expect(detail.url.searchParams.get('id')).toBe('bill/one')
    const exchange = calls.find(call => call.url.pathname.endsWith('/acc/score/score-use'))!
    expect(exchange.init?.method).toBe('POST')
    expect(JSON.parse(String(exchange.init?.body))).toEqual({ ep: { id: 'wallet-1' }, score: 300, type: 1 })
    const status = calls.find(call => call.url.pathname.endsWith('/ui/app/dev/status'))!
    expect(status.url.searchParams.get('did')).toBe('460088696945')
    expect(status.url.searchParams.get('more')).toBe('false')
    expect(status.url.searchParams.get('promo')).toBe('false')
    const qr = calls.find(call => call.url.pathname.endsWith('/qr/use'))!
    expect(qr.url.searchParams.get('id')).toBe('qr fixture')
  })
})
