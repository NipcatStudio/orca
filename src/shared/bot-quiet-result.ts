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
import {
  BOT_SENTENCE_PUNCTUATION,
  isBalancedInlineMarker,
  trailingInlineMarkerCut,
  wrappedMarkerEnd
} from './bot-quiet-inline-marker'
import {
  HEADING_OR_BREAK_LINE,
  HTML_BLOCK_TAG,
  indentWidth,
  interruptsParagraph,
  listItemPrefix,
  markdownScanStart,
  splitBlockquotePrefix
} from './markdown/markdown-code-span-scanner'
import {
  createMarkdownFenceTracker,
  findMarkdownLineEnd,
  skipMarkdownLineBreak
} from './markdown/markdown-fence-scanner'
import { createHtmlBlockTracker } from './markdown/markdown-html-block'

export { isBotProseBlock, isQuietBotMessageBlocks, quietBotAnswerBlocks } from './bot-quiet-blocks'

export {
  BOT_QUIET_MARKER,
  classifyQuietBotResult,
  type QuietBotResultMatchKind,
  type QuietBotResultOptions
}

/** The marker and nothing else. Outside a bot's chat any other text, such as `NO_REPLY.md`, is a
 *  real answer. */
export function isExactQuietMarker(message: string): boolean {
  return message.trim() === BOT_QUIET_MARKER
}

/** A standalone marker, including Markdown dressing, short glued token slips, and bookended
 *  self-corrections (when `allowDirtyTail !== false`). */
export function isQuietBotResult(message: string, options?: QuietBotResultOptions): boolean {
  return classifyQuietBotResult(message, options) !== null
}

const MARKER_WITH_CLOSER = new RegExp(`(?:^|\\s)([\`*_]*${BOT_QUIET_MARKER}\\S*[\`*_~])`, 'g')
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

const CLOSING_FENCE = /^(`{3,}|~{3,})[ \t]*$/
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/

const CHAT_HTML_START = /^<(?:!--|\?|![a-z]|(?:pre|script|style|textarea)(?=[ \t>]|$))/i
// Chat treats meta like other standalone tags, even though marked lists it as a block tag.
const BLOCK_TAG = new RegExp(`^</?(?!meta\\b)(?:${HTML_BLOCK_TAG})(?:[ \\t>]|/>|$)`, 'i')

// A standalone tag can start a block outside a paragraph. Only a quoted
// attribute value may contain an angle bracket inside the tag.
const TAG_ATTRIBUTE = /[ \t]+[a-z_:][\w.:-]*(?:[ \t]*=[ \t]*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?/
  .source
const STANDALONE_TAG = new RegExp(
  String.raw`^<(?:/[a-z][a-z0-9-]*[ \t]*|[a-z][a-z0-9-]*(?:${TAG_ATTRIBUTE})*[ \t]*/?)>[ \t]*$`,
  'i'
)

function opensChatHtml(line: string, inParagraph: boolean): boolean {
  return (
    line.startsWith('<') &&
    (line.startsWith('<![CDATA[') ||
      CHAT_HTML_START.test(line) ||
      BLOCK_TAG.test(line) ||
      (!inParagraph && STANDALONE_TAG.test(line)))
  )
}

function interruptsChatParagraph(content: string): boolean {
  return content.startsWith('<') ? opensChatHtml(content, true) : interruptsParagraph(content)
}

// Return the end of the last code line in a run of potential markers. A marker inside code can
// precede a real one outside it. Scan the prefix once, even for a long stack of indented markers.
function lastCodeEnd(message: string, first: number, limit: number): number {
  const last = message.lastIndexOf('\n', limit - 1) + 1
  const lastIndent = indentWidth(message.slice(last, limit))
  if (first === last && lastIndent < 4 && !message.includes('```') && !message.includes('~~~')) {
    return 0
  }
  let codeEnd = 0
  let canIndentCode = true
  let quoteDepth = 0
  let quoteColumn = 0
  // Whether a setext underline would turn the open paragraph into a heading.
  let canBeTitle = false
  let html = createHtmlBlockTracker('chat')
  let fences = createMarkdownFenceTracker()
  // Text columns of the open list items; a line left of one ends it, and a fence inside it.
  const itemColumns: number[] = []
  const itemColumn = (): number => itemColumns.at(-1) ?? 0
  const endItemsRightOf = (indent: number): void => {
    while (itemColumns.length > 0 && indent < itemColumns.at(-1)!) {
      itemColumns.pop()
      canIndentCode ||= fences.insideFence && itemColumns.length === 0
      quoteDepth = 0
      quoteColumn = 0
      canBeTitle = false
      fences = createMarkdownFenceTracker()
    }
  }
  // Chat accepts trailing tabs but rejects mixed backtick and tilde runs.
  const closeFence = (line: string) => fences.consume(CLOSING_FENCE.exec(line)?.[1] ?? '')
  const consumeBlock = (
    content: string,
    indent: number,
    continuation: boolean,
    list: 'item' | 'ordinal' | null
  ): void => {
    if (fences.insideFence) {
      canIndentCode = closeFence(content)
      return
    }
    const { depth, rest } = splitBlockquotePrefix(content)
    // A quoted paragraph can continue even though its prefix interrupted the outer one.
    const titleOpen = canBeTitle && !canIndentCode && list !== 'item'
    const offset = indentWidth(rest) - (depth === quoteDepth ? quoteColumn : 0)
    const sameItem = depth === quoteDepth && offset >= 0
    const inParagraph = sameItem && (continuation || titleOpen)
    if (offset >= 4) {
      canIndentCode ||= depth > quoteDepth
      return
    }
    const quotedItem =
      depth && (!inParagraph || interruptsChatParagraph(rest.trimStart()))
        ? listItemPrefix(rest)
        : undefined
    const body = quotedItem ? rest.slice(quotedItem.length) : rest.trimStart()
    const underline =
      titleOpen && sameItem && indent >= itemColumn() && SETEXT_UNDERLINE.test(body) && !quotedItem
    // An outdented continuation keeps its paragraph but cannot be its underline.
    const lazyQuote =
      !quotedItem &&
      list !== 'item' &&
      !canIndentCode &&
      depth <= quoteDepth &&
      !sameItem &&
      !interruptsChatParagraph(rest.trimStart())
    if (!continuation && !lazyQuote) {
      quoteDepth = depth
      quoteColumn = quotedItem?.column ?? (sameItem ? quoteColumn : 0)
      canBeTitle = !interruptsChatParagraph(body)
    } else if (list === 'ordinal') {
      // A later ordinal stays in the paragraph but prevents a setext heading.
      canBeTitle = false
    }
    if (fences.consume(body)) {
      canBeTitle = false
      canIndentCode = false
    } else if (html.consume(body, opensChatHtml(body, !quotedItem && inParagraph))) {
      canBeTitle = false
      canIndentCode = !html.insideBlock
    } else {
      canIndentCode = (depth > 0 && !rest.trim()) || underline || HEADING_OR_BREAK_LINE.test(body)
    }
  }
  for (let pos = markdownScanStart(message, first); pos < limit;) {
    const end = findMarkdownLineEnd(message, pos)
    const text = message.slice(pos, end)
    let codeLine = false
    if (html.insideBlock || (fences.insideFence && quoteDepth > 0)) {
      // A block cannot outlive its containing quote or list item. Inside it,
      // blank lines do not start indented code in comments or raw elements.
      const { depth, rest } = splitBlockquotePrefix(text.trimStart())
      if (
        depth < quoteDepth ||
        (text.trim() && indentWidth(text) < itemColumn()) ||
        (rest.trim() && indentWidth(rest) < quoteColumn)
      ) {
        quoteColumn = 0
        quoteDepth = 0
        html = createHtmlBlockTracker('chat')
        fences = createMarkdownFenceTracker()
        canIndentCode = true
      } else {
        if (fences.insideFence) {
          canIndentCode =
            depth === quoteDepth &&
            indentWidth(rest) < quoteColumn + 4 &&
            closeFence(rest.trimStart())
        } else {
          html.consume(depth === quoteDepth ? rest : text, false)
          canIndentCode = !html.insideBlock
        }
        pos = skipMarkdownLineBreak(message, end)
        continue
      }
    }
    if (text.trim()) {
      let indent = indentWidth(text)
      let content = text.trimStart()
      const itemPrefix = listItemPrefix(text)
      // Only an ordered list starting at 1 interrupts ordinary prose. Later numbers can still
      // start items at a list or blockquote boundary.
      const inContainer = indent < itemColumn() || quoteDepth > 0
      const continuation: boolean =
        !canIndentCode &&
        !fences.insideFence &&
        !(itemPrefix && inContainer) &&
        !interruptsChatParagraph(content)
      if (!continuation) {
        endItemsRightOf(indent)
      }
      const item: typeof itemPrefix =
        !continuation && !fences.insideFence && indent < itemColumn() + 4 ? itemPrefix : undefined
      if (item) {
        indent = item.indent
        itemColumns.push(item.column)
        content = text.slice(item.length)
      }
      const codeIndent = indent >= itemColumn() + 4
      codeLine = fences.insideFence || (codeIndent && canIndentCode)
      if (item && (codeIndent || !content)) {
        canIndentCode = true
      } else if (!codeIndent) {
        consumeBlock(content, indent, continuation, item ? 'item' : itemPrefix ? 'ordinal' : null)
      }
    } else {
      canIndentCode = true
    }
    if (pos >= first && codeLine) {
      codeEnd = pos + text.trimEnd().length
    }
    pos = skipMarkdownLineBreak(message, end)
  }
  return codeEnd
}

function isInlineMarker(
  token: string,
  punctuation: string,
  streaming: boolean,
  allowDirtyTail = true
): boolean {
  // A CJK explanation can follow NO_REPLY without a space.
  if (
    /[\u3002\uFF01\uFF1F]/u.test(punctuation) &&
    /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/u.test(token)
  ) {
    return false
  }
  return streaming
    ? isGrowingMarker(token, allowDirtyTail)
    : isQuietBotResult(token, { allowDirtyTail })
}

function withoutTrailingMarker(
  message: string,
  streaming: boolean,
  allowDirtyTail = true
): string {
  const limit = message.trimEnd().length
  let end = limit
  const streamLastLine = streaming && !message.includes('\n', end)
  const quietOptions: QuietBotResultOptions = { allowDirtyTail }
  let markerStart = limit
  let indentedMarker = false
  while (end > 0) {
    const start = message.lastIndexOf('\n', end - 1) + 1
    const line = message.slice(start, end).trimEnd()
    const words = line.trimStart()
    // A partial marker is only possible on the line the model is still writing.
    const skippedMarker = markerStart < limit
    const streamingLine = !skippedMarker && streamLastLine
    const matchesMarker = streamingLine
      ? (text: string) => isGrowingMarker(text, allowDirtyTail)
      : (text: string) => isQuietBotResult(text, quietOptions)
    if (matchesMarker(words) || (skippedMarker && !words)) {
      if (words) {
        markerStart = start
        indentedMarker ||= words !== line
      }
      end = start - 1
      continue
    }
    // Plain, unindented stacks outside fences need no Markdown scan.
    if (skippedMarker && (indentedMarker || message.includes('```') || message.includes('~~~'))) {
      const codeEnd = lastCodeEnd(message, markerStart, limit)
      if (codeEnd) {
        return codeEnd === limit ? message : message.slice(0, codeEnd)
      }
    }
    const cut = allowDirtyTail
      ? trailingInlineMarkerCut(line, {
          message,
          marker: BOT_QUIET_MARKER,
          streamingLine,
          matchesMarker: (token, punctuation) =>
            isInlineMarker(token, punctuation, streamingLine, allowDirtyTail),
          isCodeLine: () => lastCodeEnd(message, start, start + line.length) === start + line.length
        })
      : -1
    if (cut === -1 && !skippedMarker) {
      return message
    }
    const keep = start + (cut === -1 ? line.length : cut)
    const scanFrom = cut === -1 ? start : keep
    const continuation = message.slice(scanFrom, limit).split(/\r?\n[ \t]*\r?\n/, 1)[0]
    let lastCloser = 0
    for (const match of continuation.matchAll(MARKER_WITH_CLOSER)) {
      const at = scanFrom + match.index + match[0].length
      if (!isBalancedInlineMarker(match[1]!, BOT_QUIET_MARKER, streamLastLine && at >= limit)) {
        lastCloser = at
      }
    }
    const close = wrappedMarkerEnd(message, scanFrom, lastCloser, BOT_QUIET_MARKER)
    if (close > scanFrom) {
      const markerEnd = findMarkdownLineEnd(message, close)
      const tail = message.slice(close, markerEnd).trimEnd()
      const punctuation = BOT_SENTENCE_PUNCTUATION.exec(tail)?.[0]
      if (punctuation) {
        const token = tail.slice(punctuation.length).trimStart()
        const growing = streamLastLine && markerEnd >= limit
        if (
          isInlineMarker(token, punctuation, growing, allowDirtyTail) &&
          isBalancedInlineMarker(token, BOT_QUIET_MARKER, growing)
        ) {
          return message.slice(0, close + punctuation.length)
        }
      }
      return markerEnd >= limit ? message : message.slice(0, markerEnd).trimEnd()
    }
    return message.slice(0, keep)
  }
  return markerStart < limit ? '' : message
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
  /** In a bot's chat, where a dressed marker counts and one beside a reply's words goes too. */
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
    (BOT_QUIET_MARKER.startsWith(bare) || isQuietBotResult(words, { allowDirtyTail }))
  )
}

/** Whether a whole reply still arriving may yet end as only the marker. */
export function mayEndAsQuietMarker(
  message: string,
  botAnswer: boolean,
  allowDirtyTail = true
): boolean {
  if (!botAnswer) {
    return BOT_QUIET_MARKER.startsWith(message.trimStart()) || isExactQuietMarker(message)
  }
  const leading = allowDirtyTail ? GLUED_LEADING_MARKER_LINES : STRICT_LEADING_MARKER_LINES
  const lastLine = message.trim().replace(leading, '').trimStart()
  return !lastLine.replace(MARKER_DRESSING, '') || isGrowingMarker(lastLine, allowDirtyTail)
}

/** A quiet answer that said nothing reads "Nothing to report" unless its turn acted. */
export function quietBotSaysNothingToReport(
  row: Pick<QuietBotAnswerRow, 'inAutomationTurn' | 'inActingTurn'>
): boolean {
  return !row.inAutomationTurn && !row.inActingTurn
}

/** An agent's reply never draws as only its marker; only a settled turn that said and did nothing
 *  reads "Nothing to report", and not under the automation row that opened it. */
export function quietBotAnswer(
  words: string,
  row: QuietBotAnswerRow
): { quiet: boolean; words: string; nothingToReport: boolean } {
  if (!row.botAnswer && !isExactQuietMarker(words)) {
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
