import { Problem, snowflake } from './config.ts'
import { record, text } from './messages.ts'
const API_BASE = 'https://discord.com/api/v10'
const HTTP_ERRORS: Record<number, string> = {
  401: 'Invalid Bot Token. Check or reset it in Discord.',
  403: 'Access denied. Check the bot’s server permissions.',
  404: 'Server or bot not found. Refresh the server list.',
  429: 'Discord rate limit reached. Wait before retrying.'
}

export const invalid = () => new Problem('Unexpected Discord response. Refresh and try again.')
export const rows = (v: unknown) => {
  if (!Array.isArray(v)) {
    throw invalid()
  }
  return v.map(record)
}
export const id = (v: unknown) => {
  const s = text(v)
  if (!snowflake(s)) {
    throw invalid()
  }
  return s
}
export const bits = (v: unknown) => {
  const s = text(v)
  if (!/^\d{1,30}$/.test(s)) {
    throw invalid()
  }
  return BigInt(s)
}
function apiUrl(path: string) {
  if (!path.startsWith('/')) {
    throw invalid()
  }
  const url = new URL(API_BASE + path)
  if (url.origin !== 'https://discord.com' || !url.pathname.startsWith('/api/v10/')) {
    throw invalid()
  }
  return url.toString()
}

export function discord(rawToken: string, signal?: AbortSignal) {
  const token = rawToken.trim()
  if (!token || /\s/.test(token) || token.length > 512) {
    throw new Problem('Enter a valid Bot Token.')
  }
  const timeout = AbortSignal.timeout(12000)
  const abort = signal ? AbortSignal.any([signal, timeout]) : timeout
  return async (path: string) => {
    const url = apiUrl(path)
    try {
      const res = await fetch(url, {
        headers: { Authorization: `Bot ${token}` },
        signal: abort,
        redirect: 'error'
      })
      if (!res.ok) {
        void res.body?.cancel().catch(() => {})
        throw new Problem(HTTP_ERRORS[res.status] ?? 'Discord request failed. Try again later.')
      }
      const result: unknown = await res.json()
      if (JSON.stringify(result).includes(token)) {
        throw invalid()
      }
      return result
    } catch (e) {
      if (e instanceof Problem) {
        throw e
      }
      throw new Problem(
        abort.aborted
          ? 'Discord request timed out or was canceled.'
          : 'Cannot reach Discord. Check your connection and retry.'
      )
    }
  }
}
