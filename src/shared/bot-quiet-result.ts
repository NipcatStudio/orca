import {
  BOT_QUIET_MARKER,
  classifyQuietBotResult,
  GLUED_MARKER_TAIL,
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
import { isTextBlock, type NativeChatBlock } from './native-chat/native-chat-types'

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
const GLUED_INLINE_MARKER_START = new RegExp(`^${BOT_QUIET_MARKER}${GLUED_MARKER_TAIL}[ \\t]+`, 'u')
const GLUED_LEADING_MARKER_LINES = new RegExp(
  `^(?:[ \\t]*[\`*_]*${BOT_QUIET_MARKER}${GLUED_MARKER_TAIL}[ \\t]*\\r?\\n(?:[ \\t]*\\r?\\n)*)+`,
  'u'
)

function withoutLeadingMarker(message: string, allowDirtyTail = true): string {
  const start = message.trimStart()
  const leading = allowDirtyTail ? GLUED_LEADING_MARKER_LINES : STRICT_LEADING_MARKER_LINES
  const inline = allowDirtyTail ? GLUED_INLINE_MARKER_START : STRICT_INLINE_MARKER_START
  const prefix = leading.exec(start) ?? inline.exec(start)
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
  const cleaned = withoutTrailingMarker(
    withoutLeadingMarker(message, allowDirtyTail),
    false,
    allowDirtyTail
  )
  return cleaned.trim() && !isQuietBotResult(cleaned, options) ? cleaned : message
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
    return {
      quiet: false,
      words: withoutTrailingMarker(
        withoutLeadingMarker(words, allowDirtyTail),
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

/** A text block with words that are not the quiet marker. */
export function isBotProseBlock(block: NativeChatBlock): boolean {
  return isTextBlock(block) && Boolean(block.text.trim()) && !isQuietBotResult(block.text)
}

function isBotProseBlockWithOptions(
  block: NativeChatBlock,
  options: QuietBotResultOptions
): boolean {
  return isTextBlock(block) && Boolean(block.text.trim()) && !isQuietBotResult(block.text, options)
}

/** Whether a message's text blocks are all quiet markers (matches `quietBotAnswerBlocks`). */
export function isQuietBotMessageBlocks(
  blocks: readonly NativeChatBlock[],
  options?: QuietBotResultOptions
): boolean {
  let sawText = false
  for (const block of blocks) {
    if (!isTextBlock(block) || !block.text.trim()) {
      continue
    }
    sawText = true
    if (!isQuietBotResult(block.text, options)) {
      return false
    }
  }
  return sawText
}

/** Keep block order and identity for mobile's paced prose and attachments. */
export function quietBotAnswerBlocks(
  blocks: NativeChatBlock[],
  row: QuietBotAnswerRow
): { blocks: NativeChatBlock[]; nothingToReport: boolean } {
  if (!row.botAnswer) {
    return { blocks, nothingToReport: false }
  }
  const allowDirtyTail = row.allowDirtyTail !== false
  const options: QuietBotResultOptions = { allowDirtyTail }
  const hasText = (block: NativeChatBlock) => isTextBlock(block) && Boolean(block.text.trim())
  const hasMarker = (block: NativeChatBlock) =>
    isTextBlock(block) && isQuietBotResult(block.text, options)
  const firstText = blocks.findIndex(hasText)
  if (firstText === -1) {
    return { blocks, nothingToReport: false }
  }
  const lastText = blocks.findLastIndex(hasText)
  const multiple = firstText !== lastText
  const first =
    multiple && hasMarker(blocks[firstText]!)
      ? blocks.findIndex((block) => isBotProseBlockWithOptions(block, options))
      : firstText
  if (first === -1) {
    return {
      blocks: blocks.filter((block) => !hasText(block)),
      nothingToReport: !row.streaming && quietBotSaysNothingToReport(row)
    }
  }
  const last =
    multiple && hasMarker(blocks[lastText]!)
      ? blocks.findLastIndex((block) => isBotProseBlockWithOptions(block, options))
      : lastText
  const firstBlock = blocks[first]!
  const lastBlock = blocks[last]!
  if (!isTextBlock(firstBlock) || !isTextBlock(lastBlock)) {
    return { blocks, nothingToReport: false }
  }
  const leading =
    first === last ? firstBlock.text : withoutLeadingMarker(firstBlock.text, allowDirtyTail)
  const answer = quietBotAnswer(lastBlock.text, row)
  if (
    first === firstText &&
    last === lastText &&
    answer.words === lastBlock.text &&
    leading === firstBlock.text
  ) {
    return { blocks, nothingToReport: false }
  }
  const shown = blocks.flatMap((block, index) => {
    if ((index < first || index > last) && hasText(block)) {
      return []
    }
    const text = index === last ? answer.words : index === first ? leading : undefined
    return text === undefined || !isTextBlock(block) || text === block.text
      ? [block]
      : text
        ? [{ ...block, text }]
        : []
  })
  const hasWords = shown.some((each) => isTextBlock(each) && each.text.trim())
  if (multiple && !row.streaming && !hasWords) {
    return { blocks, nothingToReport: false }
  }
  return {
    blocks: shown,
    nothingToReport: answer.nothingToReport && !hasWords
  }
}
