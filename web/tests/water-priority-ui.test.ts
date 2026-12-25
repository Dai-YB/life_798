// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'

it('取水优先和退出确认均需明确同意；只申请暂停，不自动重放取水', async () => {
  history.replaceState(null, '', '/')
  document.body.innerHTML = '<div id="root"></div>'
  const account = { id: 8, name: '手机账号', phone: '13800000008', authUntil: Date.now() + 86400000, availableScore: 100, walletBalance: 1, todayGained: 10 }
  const deviceId = '460088696945'
  const posts: { path: string; accountId: string | null; body: any }[] = []
  const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true).mockReturnValueOnce(false).mockReturnValueOnce(true)
  vi.stubGlobal('confirm', confirm)
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body || '{}'))
    if (init.method === 'POST') posts.push({ path, accountId: new Headers(init.headers).get('X-Account-Id'), body })
    if (path === '/api/auth/me') return Response.json({ account, accounts: [account] })
    if (path === '/api/dashboard') return Response.json({ account, devices: [{ deviceId }], runningSessions: [], recentWater: [], usage: { today: {}, month: {}, year: {} } })
    if (path === '/api/water/start') return Response.json({ code: 'SCORE_TASK_ACTIVE', runId: 19, error: '积分任务正在运行' }, { status: 409 })
    if (path === '/api/water/pause-tasks') return Response.json({ message: '已申请暂停' }, { status: 202 })
    if (path === '/api/auth/logout' && !body.confirmRunning) return Response.json({ code: 'WATER_LOGOUT_CONFIRM', error: '其他账号正在取水，退出不会停水' }, { status: 409 })
    return Response.json({ items: [] })
  })
  const click = async (label: string) => {
    const button = await vi.waitFor(() => {
      const target = Array.from(document.querySelectorAll('button')).find(b => b.textContent === label && !b.disabled)
      if (!target) throw new Error(`未找到按钮 ${label}`)
      return target
    }, { timeout: 5000 })
    button.click()
  }
  try {
    await import('../src/main.tsx')
    await click('开始取水')
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
    expect(posts.map(p => p.path)).toEqual(['/api/water/start'])
    await click('开始取水')
    await vi.waitFor(() => expect(document.querySelector('.toast')?.textContent).toContain('已申请暂停'))
    expect(posts.at(-1)).toEqual({ path: '/api/water/pause-tasks', accountId: '8', body: { deviceId, runId: 19 } })
    await click('账单')
    await click('退出登录')
    await click('退出本机全部账号')
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(3))
    expect(document.querySelector('.logout-modal')).not.toBeNull()
    await click('退出本机全部账号')
    await vi.waitFor(() => expect(document.querySelector('.login-page')).not.toBeNull())
    expect(posts.filter(p => p.path === '/api/auth/logout').map(p => p.body.confirmRunning)).toEqual([false, false, true])
    expect(posts.filter(p => p.path.startsWith('/api/water/')).map(p => p.path)).toEqual(['/api/water/start', '/api/water/start', '/api/water/pause-tasks'])
  } finally { vi.unstubAllGlobals() }
})
