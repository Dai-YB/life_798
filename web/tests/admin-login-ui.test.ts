// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'

it('管理页可先核验状态，再经一个短信入口验证用水和积分', async () => {
  history.replaceState(null, '', '/life798')
  document.body.innerHTML = '<div id="root"></div>'
  const account = { id: 1, name: '测试账号', phone: '13800000001', enabled: true, appLogin: true, appLoginState: 'valid', userLoginState: 'unknown', authUntil: Date.now()+86400000 }
  const posts: Array<{path: string; body: any}> = []
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (init.method === 'POST') posts.push({ path, body: JSON.parse(String(init.body || '{}')) })
    if (path === '/api/admin/accounts') return Response.json({ items: [account] })
    if (path === '/api/admin/tasks') return Response.json({ items: [
      { id: 1, status: 'pending', started_at: Date.now(), canVerify: 0 },
      { id: 2, status: 'pending', started_at: Date.now(), canVerify: 1 }
    ] })
    if (path.endsWith('/login-check')) {
      account.userLoginState = 'valid'
      return Response.json({ message: '核验完成' })
    }
    if (path.endsWith('/captcha')) return Response.json({ key: 'test-only', image: 'data:image/png;base64,AA==' })
    if (path.endsWith('/sms')) return Response.json({ challengeId: 'a'.repeat(32) })
    return Response.json({})
  })
  const click = async (label: string) => {
    const button = await vi.waitFor(() => {
      const target = Array.from(document.querySelectorAll('button')).find(b => b.textContent === label && !b.disabled)
      if (!target) throw new Error(`等待按钮 ${label}`)
      return target
    })
    button.click()
  }
  const fill = async (selector: string, value: string) => {
    const input = await vi.waitFor(() => {
      const field = document.querySelector<HTMLInputElement>(selector)
      if (!field || field.disabled) throw new Error(`等待输入框 ${selector}`)
      return field
    })
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  try {
    await import('../src/main.tsx')
    await click('核验状态')
    await vi.waitFor(() => expect(document.querySelector('.login-pills')?.textContent).toContain('积分有效'))
    expect(posts.map(p => p.path)).toEqual(['/api/admin/accounts/1/login-check'])
    await click('短信验证')
    await fill('.captcha-row input', 'ABCD')
    expect(document.querySelector('.platform-select')).toBeNull()
    await click('发送短信验证码')
    await fill('.modal input[inputmode="numeric"]:not([readonly])', '123456')
    await click('完成验证')
    await vi.waitFor(() => expect(document.querySelector('.modal')).toBeNull())
    expect(posts.slice(1)).toMatchObject([
      { path: '/api/admin/sms', body: { platform: 'unified', phone: account.phone } },
      { path: '/api/admin/verify', body: { platform: 'unified', phone: account.phone, challengeId: 'a'.repeat(32) } }
    ])
    expect(document.querySelectorAll('.run-actions button')).toHaveLength(1)
    await click('仅核验，不重发')
    expect(posts.at(-1)?.path).toBe('/api/admin/tasks/2/retry')
  } finally {
    vi.unstubAllGlobals()
  }
})
