import {
  ASCII_META_TEXT,
  BOT_QUIET_MARKER,
  classifyQuietBotResult,
  GLUED_MARKER_TAIL,
  isStreamingDirtyTailBookendPrefix,
  STRICT_MARKER_TAIL,
  type QuietBotResultMatchKind,
  type QuietBotResultOptions
} from './bot-quiet-dirty-tail'
import { trailingInlineMarkerCut } from './bot-quiet-inline-marker'
import {
  createMarkdownFenceTracker,
  findMarkdownLineEnd,
  skipMarkdownLineBreak
} from './markdown/markdown-fence-scanner'

export { isBotProseBlock, isQuietBotMessageBlocks, quietBotAnswerBlocks } from './bot-quiet-blocks'

export {
  BOT_QUIET_MARKER,
  classifyQuietBotResult,
  type QuietBotResultMatchKind,
  type QuietBotResultOptions
}

/** A standalone marker, including Markdown dressing, short glued token slips, and bookended
 *  self-corrections (when `allowDirtyTail !== false`). */
export function isQuietBotResult(message: string, options?: QuietBotResultOptions): boolean {
  return classifyQuietBotResult(message, options) !== null
}

const STRICT_INLINE_MARKER_START = new RegExp(`^${BOT_QUIET_MARKER}${STRICT_MARKER_TAIL}[ \\t]+`)
const STRICT_LEADING_MARKER_LINES = new RegExp(
  `^(?:[ \\t]*[\`*_]*${BOT_QUIET_MARKER}${STRICT_MARKER_TAIL}[ \\t]*\\r?\\n(?:[ \\t]*\\r?\\n)*)+`
)
// Require an uppercase ASCII sentence start for inline glued stripping so discussions like
// "NO_REPLY力量 是..." or "NO_REPLYgm is..." keep their subject while "NO_REPLYgm Checked it." strips.
const GLUED_INLINE_MARKER_START = new RegExp(
  `^${BOT_QUIET_MARKER}${GLUED_MARKER_TAIL}[ \\t]+(?=[A-Z])`,
  'u'
)
const GLUED_LEADING_MARKER_LINES = new RegExp(
  `^(?:[ \\t]*[\`*_]*${BOT_QUIET_MARKER}${GLUED_MARKER_TAIL}[ \\t]*\\r?\\n(?:[ \\t]*\\r?\\n)*)+`,
  'u'
)
const GLUED_SLIP_LEADING_LINE = new RegExp(
  `^[ \\t]*[\`*_]*${BOT_QUIET_MARKER}[\\p{L}\\p{N}][\\p{L}\\p{N}\\p{M}_-]{0,15}${STRICT_MARKER_TAIL}[ \\t]*\\r?\\n`,
  'u'
)

export function withoutLeadingQuietMarker(message: string, allowDirtyTail = true): string {
  const start = message.trimStart()
  const leading = allowDirtyTail ? GLUED_LEADING_MARKER_LINES : STRICT_LEADING_MARKER_LINES
  const prefix =
    leading.exec(start) ??
    STRICT_INLINE_MARKER_START.exec(start) ??
    (allowDirtyTail ? GLUED_INLINE_MARKER_START.exec(start) : null)
  return prefix ? start.slice(prefix[0].length) : message
}

function isIndentedCodeLine(line: string): boolean {
  let col = 0
  for (let i = 0; i < line.length; i += 1) {
    const code = line.charCodeAt(i)
    if (code === 32) {
      col += 1
    } else if (code === 9) {
      col += 4 - (col % 4)
    } else {
      return false
    }
    if (col >= 4) {
      return true
    }
  }
  return false
}

// Indented code cannot interrupt a paragraph: require start of message or a blank line above the run.
function isIndentedCodeBlock(message: string, start: number, line: string): boolean {
  if (!isIndentedCodeLine(line)) {
    return false
  }
  let pos = start
  while (pos > 0) {
    const prevEnd = pos - 1
    const prevStart = message.lastIndexOf('\n', prevEnd - 1) + 1
    const prev = message.slice(prevStart, prevEnd).trimEnd()
    if (!prev) {
      return true
    }
    if (!isIndentedCodeLine(prev)) {
      return false
    }
    pos = prevStart
  }
  return true
}

function isLineInCodeBlock(message: string, start: number, line: string): boolean {
  if (isIndentedCodeBlock(message, start, line)) {
    return true
  }
  if (!message.includes('```') && !message.includes('~~~')) {
    return false
  }
  const fences = createMarkdownFenceTracker()
  for (let pos = 0; pos < start;) {
    const end = findMarkdownLineEnd(message, pos)
    fences.consumeRange(message, pos, Math.min(end, start))
    const next = skipMarkdownLineBreak(message, end)
    if (next <= pos) {
      break
    }
    pos = next
  }
  return fences.insideFence || fences.consume(line)
}

function withoutTrailingMarker(message: string, streaming: boolean, allowDirtyTail = true): string {
  let end = message.trimEnd().length
  const streamLastLine = streaming && !message.includes('\n', end)
  const quietOptions: QuietBotResultOptions = { allowDirtyTail }
  let skippedMarker = false
  while (end > 0) {
    const start = message.lastIndexOf('\n', end - 1) + 1
    const line = message.slice(start, end).trimEnd()
    const words = line.trimStart()
    // A partial marker is only possible on the line the model is still writing.
    const streamingLine = !skippedMarker && streamLastLine
    const matchesMarker = streamingLine
      ? (text: string) => isGrowingMarker(text, allowDirtyTail)
      : (text: string) => isQuietBotResult(text, quietOptions)
    if (matchesMarker(words) || (skippedMarker && !words)) {
      skippedMarker = true
      end = start - 1
      continue
    }
    if (allowDirtyTail) {
      const cut = trailingInlineMarkerCut(line, {
        marker: BOT_QUIET_MARKER,
        streamingLine,
        matchesMarker,
        isCodeLine: () => isLineInCodeBlock(message, start, line)
      })
      if (cut !== -1) {
        return message.slice(0, start + cut)
      }
    }
    return skippedMarker ? message.slice(0, start + line.length) : message
  }
  return skippedMarker ? '' : message
}

/** Clean mixed replies from older bot contexts after the original reply's silence is decided. */
export function stripQuietBotMarker(message: string, options?: QuietBotResultOptions): string {
  if (!message.includes(BOT_QUIET_MARKER)) {
    return message
  }
  const allowDirtyTail = options?.allowDirtyTail !== false
  const withoutLead = withoutLeadingQuietMarker(message, allowDirtyTail)
  const cleaned = withoutTrailingMarker(withoutLead, false, allowDirtyTail)
  if (!cleaned.trim() || isQuietBotResult(cleaned, options)) {
    return message
  }
  if (
    allowDirtyTail &&
    GLUED_SLIP_LEADING_LINE.test(message.trimStart()) &&
    cleaned !== withoutLead &&
    cleaned.length <= 160 &&
    cleaned.includes(BOT_QUIET_MARKER) &&
    ASCII_META_TEXT.test(cleaned)
  ) {
    return message
  }
  return cleaned
}

/** The words a bot can deliver from its reply. */
export function quietBotResultText(message: string, options?: QuietBotResultOptions): string {
  return isQuietBotResult(message, options) ? '' : stripQuietBotMarker(message, options)
}

export type QuietBotAnswerRow = {
  /** An assistant row in a bot's chat. */
  botAnswer: boolean
  /** Still streaming, so the marker may yet be followed by more. */
  streaming: boolean
  /** An automation's row opened the turn, which already says what ran. */
  inAutomationTurn: boolean
  /** The turn changed an item, posted or otherwise did something others see. */
  inActingTurn: boolean
  /** False on direct person turns so quoting malformed markers to the user is never swallowed. */
  allowDirtyTail?: boolean
}

const MARKER_DRESSING = /^[`*_]*/

/** A possible whole marker while it is still arriving. */
function isGrowingMarker(words: string, allowDirtyTail = true): boolean {
  const bare = words.replace(MARKER_DRESSING, '')
  return (
    bare.length > 0 &&
    (BOT_QUIET_MARKER.startsWith(bare) || isQuietBotResult(bare, { allowDirtyTail }))
  )
}

/** A quiet answer that said nothing reads "Nothing to report" unless its turn acted. */
export function quietBotSaysNothingToReport(
  row: Pick<QuietBotAnswerRow, 'inAutomationTurn' | 'inActingTurn'>
): boolean {
  return !row.inAutomationTurn && !row.inActingTurn
}

/** A bot chat's answer never draws its marker; only a settled turn that said and did nothing reads
 *  "Nothing to report", and not under the automation row that opened it. */
export function quietBotAnswer(
  words: string,
  row: QuietBotAnswerRow
): { quiet: boolean; words: string; nothingToReport: boolean } {
  if (!row.botAnswer) {
    return { quiet: false, words, nothingToReport: false }
  }
  const allowDirtyTail = row.allowDirtyTail !== false
  const options: QuietBotResultOptions = { allowDirtyTail }
  // Still streaming, the marker may be arriving or followed by more: hold back what could be it.
  if (row.streaming) {
    const held =
      isQuietBotResult(words, options) ||
      (allowDirtyTail && isStreamingDirtyTailBookendPrefix(words))
    return {
      quiet: false,
      words: held
        ? ''
        : withoutTrailingMarker(
            withoutLeadingQuietMarker(words, allowDirtyTail),
            true,
            allowDirtyTail
          ),
      nothingToReport: false
    }
  }
  if (!isQuietBotResult(words, options)) {
    return { quiet: false, words: stripQuietBotMarker(words, options), nothingToReport: false }
  }
  return {
    quiet: true,
    words: '',
    nothingToReport: quietBotSaysNothingToReport(row)
  }
}
