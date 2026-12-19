import { classifyQuietBotResult, type QuietBotResultOptions } from '../../shared/bot-quiet-result'

export type QuietBotDirtyTailMatch = 'glued_slip' | 'self_corrected_bookend'

export type QuietBotDirtyTailLogEntry = {
  surface: string
  matchKind: QuietBotDirtyTailMatch
  length: number
}

const MAX_RECENT_KEYS = 256
const recentLogged = new Set<string>()

/** Records a sanitized diagnostic line when a dirty-tail `NO_REPLY` is suppressed (never logs message body). */
export function logQuietBotDirtyTail(
  surface: string,
  text: string,
  options?: QuietBotResultOptions & { dedupeKey?: string }
): QuietBotDirtyTailMatch | null {
  const match = classifyQuietBotResult(text, options)
  if (match !== 'glued_slip' && match !== 'self_corrected_bookend') {
    return null
  }
  const key = options?.dedupeKey
    ? `${surface}\0${options.dedupeKey}\0${match}\0${text.length}`
    : undefined
  if (key) {
    if (recentLogged.has(key)) {
      return match
    }
    if (recentLogged.size >= MAX_RECENT_KEYS) {
      recentLogged.clear()
    }
    recentLogged.add(key)
  }
  const entry: QuietBotDirtyTailLogEntry = {
    surface,
    matchKind: match,
    length: text.length
  }
  console.info('[bot-quiet-result] suppressed dirty-tail NO_REPLY', entry)
  return match
}
