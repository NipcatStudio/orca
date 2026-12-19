export {
  isDirectUserJournalMessage,
  isDirectUserNativeChatMessage,
  nativeChatDirectUserTurnKeys
} from './bot-quiet-wakeup-context'

/** A bot's whole final reply can be this marker to stay silent. */
export const BOT_QUIET_MARKER = 'NO_REPLY'

export type QuietBotResultMatchKind = 'strict' | 'glued_slip' | 'self_corrected_bookend'

export type QuietBotResultOptions = {
  /** Disables dirty-tail matching when false, keeping only strict `NO_REPLY` markers. */
  allowDirtyTail?: boolean
}

export const DIRTY_TAIL_MAX_CHARS = 240
export const DIRTY_TAIL_MAX_NON_BLANK_LINES = 4
const SELF_CORRECTION_INNER_MAX_CHARS = 160
const SELF_CORRECTION_INNER_MAX_LINES = 2
const SELF_CORRECTION_MAX_CLAUSES = 3

export const STRICT_MARKER_TAIL = '[`*_.!]*'
/** Strict Markdown dressing, or up to 16 glued word characters without spaces, leading `_`, or punctuation. */
export const GLUED_MARKER_TAIL = '(?:[`*_.!]*|[\\p{L}\\p{N}][\\p{L}\\p{N}\\p{M}_-]{0,15}[`*_.!]*)'

const STRICT_MARKER_LINE = new RegExp(`^[\`*_]*${BOT_QUIET_MARKER}${STRICT_MARKER_TAIL}$`)
const GLUED_SLIP_LINE = new RegExp(
  `^[\`*_]*${BOT_QUIET_MARKER}[\\p{L}\\p{N}][\\p{L}\\p{N}\\p{M}_-]{0,15}${STRICT_MARKER_TAIL}$`,
  'u'
)
const BARE_BOOKEND_OPEN = new RegExp(
  `^[\`*_]*${BOT_QUIET_MARKER}${STRICT_MARKER_TAIL}[ \\t]*\\r?\\n`
)
const GLUED_BOOKEND_OPEN = new RegExp(
  `^[\`*_]*${BOT_QUIET_MARKER}[\\p{L}\\p{N}][\\p{L}\\p{N}\\p{M}_-]{0,15}${STRICT_MARKER_TAIL}(?:[ \\t]*\\r?\\n|[ \\t]+)`,
  'u'
)
const BOOKEND_CLOSE_CORE = new RegExp(`${BOT_QUIET_MARKER}(${STRICT_MARKER_TAIL})$`)
export const ASCII_META_TEXT = /^[\x20-\x7E\u2013\u2014\u2018\u2019\u201C\u201D\r\n\t]+$/
const SELF_INTERRUPTION_CLAUSE =
  /^(?:wait|stop|oops|whoops|sorry|hold on|my bad|ugh|no|nope|ah|oh|uh)(?:[\s,;:\u2013\u2014-]+(?:wait|stop|oops|sorry|ah|oh|actually|(?:i )?caught myself(?: before (?:emitting|outputting|sending|replying))?|i slipped|stray (?:token|characters?|text|chars?)|let me (?:retry|try again|redo|fix that)|that['’]?s (?:just )?(?:my )?(?:thought|internal|wrong)|try again|again))*$/i

const splitWords = (words: string) => words.split(' ')
const EMISSION_VERBS = new Set(
  splitWords(
    'output outputting emit emitting reply replying respond responding return returning send sending write writing say saying print printing'
  )
)
const EXCLUSIVITY_WORDS = new Set(
  splitWords(
    'only strictly literally exact exactly just solely purely bare plain zero nothing alone itself single raw literal'
  )
)
const NO_NOUN_TARGETS = new Set(
  splitWords(
    'extra trailing leading additional other more stray character characters char chars text word words token tokens whitespace space spaces newline newlines punctuation markdown commentary explanation prose prefix suffix anything formatting symbols output'
  )
)
const DIRECTIVE_ALLOWED_WORDS = new Set([
  ...EMISSION_VERBS,
  ...EXCLUSIVITY_WORDS,
  ...NO_NOUN_TARGETS,
  ...splitWords(
    "no_reply let let's lets i i'll me should must need to now the a an this marker string message response with without any and or no else please again be stay silent silence by wait stop oops whoops sorry ok okay ah oh uh actually"
  )
])
const STREAMING_META_WORDS = new Set([
  ...DIRECTIVE_ALLOWED_WORDS,
  ...splitWords(
    "caught myself before slipped try redo fix that that's thats my thought internal wrong hold on bad ugh nope"
  )
])

const NEGATION_RE =
  /\b(?:not|don['’]?t|do not|never|avoid|cannot|can['’]?t|shouldn['’]?t|should not|instead|rather)\b/i
const NON_META_FACT_RE =
  /\d|https?:\/\/|[\\/]|#\w|\b(?:pr|prs|item|items|issue|issues|file|files|bug|bugs|test|tests|error|errors|fix|fixed|fixes|build|builds|commit|branch|pass|passed|fail|failed|check|checked|done|completed|merged|found|updated|created|deleted|deployed|released|review|reviewed|working|ready|status|report|summary)\b/i

function tokenizeClause(clause: string): string[] {
  const normalized = clause
    .replaceAll('\u2019', "'")
    .replaceAll('\u2018', "'")
    .replace(/[`*"()[\]{},;:\u2013\u2014-]/g, ' ')
    .replace(/(^|\s)'+|'+(\s|$)/g, ' ')
    .trim()
  return normalized ? normalized.toLowerCase().split(/\s+/) : []
}

function isDirectiveClause(clause: string): boolean {
  if (!clause.includes(BOT_QUIET_MARKER)) {
    return false
  }
  const tokens = tokenizeClause(clause)
  if (tokens.length === 0) {
    return false
  }
  let hasVerb = false
  let hasExclusivity = false
  let hasMarker = false
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!
    if (!DIRECTIVE_ALLOWED_WORDS.has(token)) {
      return false
    }
    if (token === 'no') {
      const next = tokens[i + 1]
      if (!next || !NO_NOUN_TARGETS.has(next)) {
        return false
      }
    }
    if (token === 'no_reply') {
      hasMarker = true
    } else if (EMISSION_VERBS.has(token)) {
      hasVerb = true
    } else if (EXCLUSIVITY_WORDS.has(token)) {
      hasExclusivity = true
    }
  }
  return hasMarker && hasVerb && hasExclusivity
}

const BOOKEND_BOUNDARY_CHARS = '.!?`"\':;)]'

function isBookendBoundaryChar(ch: string | undefined): boolean {
  return ch === undefined || /\s/.test(ch) || BOOKEND_BOUNDARY_CHARS.includes(ch)
}

function isGluedBookendMetaFallback(inner: string): boolean {
  if (
    !inner.includes(BOT_QUIET_MARKER) ||
    NEGATION_RE.test(inner) ||
    NON_META_FACT_RE.test(inner)
  ) {
    return false
  }
  return tokenizeClause(inner).some((token) => EMISSION_VERBS.has(token))
}

function nonMarkerLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (line) => line.length > 0 && !STRICT_MARKER_LINE.test(line) && !GLUED_SLIP_LINE.test(line)
    )
}

function isSelfCorrectionMetaBody(rawMiddle: string, gluedOpen: boolean): boolean {
  const lines = nonMarkerLines(rawMiddle)
  if (lines.length === 0 || lines.length > SELF_CORRECTION_INNER_MAX_LINES) {
    return false
  }
  const inner = lines.join('\n')
  if (inner.length > SELF_CORRECTION_INNER_MAX_CHARS || !ASCII_META_TEXT.test(inner)) {
    return false
  }
  const clauses = inner
    .split(/[.!?\r\n]+/)
    .map((part) => part.trim())
    .filter(Boolean)
  if (clauses.length === 0 || clauses.length > SELF_CORRECTION_MAX_CLAUSES) {
    return false
  }
  let sawDirective = false
  let allStrictClauses = true
  for (const clause of clauses) {
    if (isDirectiveClause(clause)) {
      sawDirective = true
    } else if (!SELF_INTERRUPTION_CLAUSE.test(clause)) {
      allStrictClauses = false
    }
  }
  return (allStrictClauses && sawDirective) || (gluedOpen && isGluedBookendMetaFallback(inner))
}

function findClosingSentinelStart(rest: string): number {
  const close = BOOKEND_CLOSE_CORE.exec(rest)
  if (!close) {
    return -1
  }
  const trailingDressing = close[1]!.replace(/[.!]+$/g, '')
  let start = close.index
  // Only consume leading dressing when balanced with trailing dressing so glued bare `NO_REPLY` never steals a closing backtick.
  if (trailingDressing) {
    const expectedOpen = [...trailingDressing].toReversed().join('')
    if (
      start >= expectedOpen.length &&
      rest.slice(start - expectedOpen.length, start) === expectedOpen
    ) {
      start -= expectedOpen.length
    }
  }
  return start
}

function isSelfCorrectedBookend(trimmed: string, nonBlankLines: readonly string[]): boolean {
  if (
    trimmed.length > DIRTY_TAIL_MAX_CHARS ||
    nonBlankLines.length > DIRTY_TAIL_MAX_NON_BLANK_LINES
  ) {
    return false
  }
  const glued = GLUED_BOOKEND_OPEN.exec(trimmed)
  const open = glued ?? BARE_BOOKEND_OPEN.exec(trimmed)
  if (!open) {
    return false
  }
  const rest = trimmed.slice(open[0].length)
  const closeStart = findClosingSentinelStart(rest)
  if (closeStart <= 0 || !isBookendBoundaryChar(rest[closeStart - 1])) {
    return false
  }
  return isSelfCorrectionMetaBody(rest.slice(0, closeStart), glued !== null)
}

function isStreamingTokenPrefix(token: string): boolean {
  if (STREAMING_META_WORDS.has(token) || 'no_reply'.startsWith(token)) {
    return true
  }
  for (const word of STREAMING_META_WORDS) {
    if (word.startsWith(token)) {
      return true
    }
  }
  return false
}

/** Whether a still-streaming message begins with a marker line followed only by a valid ASCII
 *  self-correction meta prefix, so streaming holds it back instead of exposing inner meta prose. */
export function isStreamingDirtyTailBookendPrefix(message: string): boolean {
  const trimmed = message.trimStart()
  if (!trimmed || trimmed.length > DIRTY_TAIL_MAX_CHARS || !trimmed.includes(BOT_QUIET_MARKER)) {
    return false
  }
  const open = GLUED_BOOKEND_OPEN.exec(trimmed) ?? BARE_BOOKEND_OPEN.exec(trimmed)
  if (!open) {
    return false
  }
  const rest = trimmed.slice(open[0].length)
  const lines = rest.trim() ? nonMarkerLines(rest) : []
  if (lines.length === 0) {
    return true
  }
  const inner = lines.join('\n')
  if (
    lines.length > SELF_CORRECTION_INNER_MAX_LINES + 1 ||
    inner.length > SELF_CORRECTION_INNER_MAX_CHARS + 16 ||
    !ASCII_META_TEXT.test(inner)
  ) {
    return false
  }
  const terminated = /[.!?\r\n]\s*$/.test(inner)
  const clauses = inner
    .split(/[.!?\r\n]+/)
    .map((part) => part.trim())
    .filter(Boolean)
  if (clauses.length === 0 || clauses.length > SELF_CORRECTION_MAX_CLAUSES + 1) {
    return false
  }
  const complete = clauses.slice(0, terminated ? clauses.length : clauses.length - 1)
  if (
    complete.some((clause) => !SELF_INTERRUPTION_CLAUSE.test(clause) && !isDirectiveClause(clause))
  ) {
    return false
  }
  if (terminated) {
    return true
  }
  const tokens = tokenizeClause(clauses.at(-1)!)
  return (
    tokens.length === 0 ||
    (tokens.slice(0, -1).every((t) => STREAMING_META_WORDS.has(t)) &&
      isStreamingTokenPrefix(tokens.at(-1)!))
  )
}

/** Classifies whether `message` is a bot quiet marker (`strict`), a short glued token-slip
 *  (`glued_slip`), a bookended self-correction (`self_corrected_bookend`), or non-quiet (`null`). */
export function classifyQuietBotResult(
  message: string,
  options?: QuietBotResultOptions
): QuietBotResultMatchKind | null {
  if (!message.includes(BOT_QUIET_MARKER)) {
    return null
  }
  const trimmed = message.trim()
  if (!trimmed) {
    return null
  }
  const nonBlankLines: string[] = []
  let allStrict = true
  let allGluedOrStrict = true
  for (const rawLine of trimmed.split('\n')) {
    const line = rawLine.trim()
    if (!line) {
      continue
    }
    nonBlankLines.push(line)
    if (STRICT_MARKER_LINE.test(line)) {
      continue
    }
    allStrict = false
    if (!GLUED_SLIP_LINE.test(line)) {
      allGluedOrStrict = false
    }
  }
  if (nonBlankLines.length === 0) {
    return null
  }
  if (allStrict) {
    return 'strict'
  }
  if (options?.allowDirtyTail === false) {
    return null
  }
  if (
    allGluedOrStrict &&
    trimmed.length <= DIRTY_TAIL_MAX_CHARS &&
    nonBlankLines.length <= DIRTY_TAIL_MAX_NON_BLANK_LINES
  ) {
    return 'glued_slip'
  }
  return isSelfCorrectedBookend(trimmed, nonBlankLines) ? 'self_corrected_bookend' : null
}
