import type { AgentJournalItemBody } from './agent-session/journal/agent-session-journal-types'
import type { NativeChatMessage } from './native-chat/native-chat-types'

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
const BOOKEND_CLOSE = new RegExp(`[\`*_]*${BOT_QUIET_MARKER}${STRICT_MARKER_TAIL}$`)
const ASCII_META_TEXT = /^[\x20-\x7E\u2013\u2014\u2018\u2019\u201C\u201D\r\n\t]+$/
const SELF_INTERRUPTION_CLAUSE =
  /^(?:wait|stop|oops|whoops|sorry|hold on|my bad|ugh|no|nope)(?:[\s,;:\u2013\u2014-]+(?:wait|stop|oops|sorry|caught myself(?: before (?:emitting|outputting|sending|replying))?|i slipped|stray (?:token|characters?|text|chars?)|let me (?:retry|try again|redo|fix that)|that['’]?s (?:just )?(?:my )?(?:thought|internal|wrong)|try again|again))*$/i

const EMISSION_VERBS = new Set(
  'output outputting emit emitting reply replying respond responding return returning send sending write writing say saying print printing'.split(
    ' '
  )
)

const EXCLUSIVITY_WORDS = new Set(
  'only strictly literally exact exactly just solely purely bare plain zero nothing alone itself'.split(
    ' '
  )
)

const NO_NOUN_TARGETS = new Set(
  'extra trailing leading additional other more stray character characters char chars text word words token tokens'.split(
    ' '
  )
)

const DIRECTIVE_ALLOWED_WORDS = new Set([
  ...EMISSION_VERBS,
  ...EXCLUSIVITY_WORDS,
  ...NO_NOUN_TARGETS,
  ..."no_reply let let's lets i i'll me should must need to now the a an this marker string message response with without and or no else please again be stay silent silence by wait stop oops whoops sorry ok okay".split(
    ' '
  )
])

function isDirectiveClause(clause: string): boolean {
  if (!clause.includes(BOT_QUIET_MARKER)) {
    return false
  }
  const normalized = clause
    .replaceAll('\u2019', "'")
    .replaceAll('\u2018', "'")
    .replace(/[`*"()[\]{},;:\u2013\u2014-]/g, ' ')
    .replace(/(^|\s)'+|'+(\s|$)/g, ' ')
    .trim()
  if (!normalized) {
    return false
  }
  const tokens = normalized.toLowerCase().split(/\s+/)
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

function isBookendBoundaryChar(ch: string | undefined): boolean {
  return ch === undefined || /\s/.test(ch) || ch === '.' || ch === '!' || ch === '?'
}

function isSelfCorrectionMetaBody(rawMiddle: string): boolean {
  const lines = rawMiddle
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (line) => line.length > 0 && !STRICT_MARKER_LINE.test(line) && !GLUED_SLIP_LINE.test(line)
    )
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
  for (const clause of clauses) {
    if (isDirectiveClause(clause)) {
      sawDirective = true
    } else if (!SELF_INTERRUPTION_CLAUSE.test(clause)) {
      return false
    }
  }
  return sawDirective
}

function isSelfCorrectedBookend(trimmed: string, nonBlankLines: readonly string[]): boolean {
  if (
    trimmed.length > DIRTY_TAIL_MAX_CHARS ||
    nonBlankLines.length > DIRTY_TAIL_MAX_NON_BLANK_LINES
  ) {
    return false
  }
  const open = GLUED_BOOKEND_OPEN.exec(trimmed) ?? BARE_BOOKEND_OPEN.exec(trimmed)
  if (!open) {
    return false
  }
  const rest = trimmed.slice(open[0].length)
  const close = BOOKEND_CLOSE.exec(rest)
  if (!close) {
    return false
  }
  const closeStart = close.index
  if (closeStart === 0 || !isBookendBoundaryChar(rest[closeStart - 1])) {
    return false
  }
  return isSelfCorrectionMetaBody(rest.slice(0, closeStart))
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

/** Whether a journal item is a direct person message in Orca chat (never mail, automation, notice, or connector). */
export function isDirectUserJournalMessage(body: AgentJournalItemBody | null | undefined): boolean {
  return (
    body?.kind === 'message' &&
    body.role === 'user' &&
    body.from === undefined &&
    body.origin === undefined &&
    body.automationRun === undefined &&
    body.memorySource === undefined &&
    body.connectorDelivery === undefined &&
    body.connectorConversation === undefined
  )
}

/** Whether a rendered transcript row is a direct person message in Orca chat. */
export function isDirectUserNativeChatMessage(message: NativeChatMessage): boolean {
  return (
    message.role === 'user' &&
    message.from === undefined &&
    message.automationRun === undefined &&
    message.orcaNotice === undefined &&
    message.restartContinuation !== true &&
    message.asker === undefined
  )
}

/** Turns containing a direct person message (not mail, automation, notice, or connector) disallow
 *  dirty-tail quiet matching so quoting a malformed marker to the user is never swallowed. */
export function nativeChatDirectUserTurnKeys(
  rows: readonly NativeChatMessage[],
  turnKeys: readonly (string | undefined)[]
): ReadonlySet<string> {
  const turns = new Set<string>()
  for (let index = 0; index < rows.length; index += 1) {
    const turnKey = turnKeys[index]
    if (turnKey !== undefined && isDirectUserNativeChatMessage(rows[index]!)) {
      turns.add(turnKey)
    }
  }
  return turns
}
