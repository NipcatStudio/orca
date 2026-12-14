import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'

export const TOKEN = 'MTIzNDU2Nzg5MDEyMzQ1Njc4.FAKE_SECRET_TOKEN.AbCdEfGhIjKlMnOpQrStUvWxYz'
export const BOT_ID = '111111111111111111'
export const APP_ID = '222222222222222222'
export const GUILD_ID = '333333333333333333'
export const ROLE_BOT = '444444444444444444'
export const ROLE_ADMIN = '555555555555555555'
export const OWNER_1 = '666666666666666666'
export const OWNER_2 = '777777777777777777'
export const FORUM_PRIVATE = '888888888888888881'
export const FORUM_PUBLIC = '888888888888888882'
export const FORUM_HIDDEN = '888888888888888883'
export const FORUM_FULL_TAGS = '888888888888888884'

export function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

export function mockDiscordFetch(
  t: TestContext,
  routes: Record<string, (url: URL, init?: RequestInit) => Response>
) {
  const seen: { url: string; auth: string | null; redirect: string | undefined }[] = []
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    )
    assert.equal(url.origin, 'https://discord.com')
    assert.ok(url.pathname.startsWith('/api/v10/'))
    const headers = new Headers(init?.headers)
    seen.push({ url: url.toString(), auth: headers.get('Authorization'), redirect: init?.redirect })
    assert.equal(init?.redirect, 'error')
    const key = url.pathname.slice('/api/v10'.length) + url.search
    const handler = routes[key] ?? routes[url.pathname.slice('/api/v10'.length)]
    if (!handler) {
      throw new Error(`Unexpected Discord path: ${key}`)
    }
    return handler(url, init)
  })
  return seen
}
