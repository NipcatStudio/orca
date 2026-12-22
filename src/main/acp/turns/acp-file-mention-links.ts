import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { nativeChatTextAttachmentParts } from '../../../shared/native-chat/attachments/native-chat-text-attachment-references'
import { splitAtProseUrlTerminators } from '../../../shared/text/prose-url-boundary'
import type { AgentJournalMessageItem } from '../../../shared/agent-session/journal/agent-session-journal-types'
import type { AgentSessionPrependedContext } from '../../native-chat/agent-session-wire/providers/structured-agent-session-dispatch-input'
import type { ContentBlock } from '../generated/acp-protocol.generated'

// The lookbehind tries each run only from its start; without it a long run costs quadratic time.
const TRAILING_PUNCTUATION = /(?<![.,;:!?)\]}`"'*])[.,;:!?)\]}`"'*]+$/
const MAX_PROSE_SCAN_CHARS = 1024
const MAX_PROSE_CUTS = 16

/** The real path of a file inside `realRoot`, null if it exists but cannot be linked; symlinks and `..` cannot leave it. */
async function fileInside(
  realRoot: string,
  path: string,
  maxBytes: number
): Promise<string | null | undefined> {
  const target = await realpath(resolve(realRoot, path)).catch(() => undefined)
  if (!target) {
    return undefined
  }
  // Byte-exact: Unicode or case folding would admit a sibling folder on Linux.
  const inside = relative(realRoot, target)
  if (!inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    return null
  }
  return (await stat(target).then(
    (info) => info.isFile() && info.size <= maxBytes,
    () => false
  ))
    ? target
    : null
}

/** One link per `@path` naming a file inside `root`; larger files stay text for the agent's own tools. */
export async function acpFileMentionLinks(
  texts: readonly string[],
  root: string,
  maxBytes: number
): Promise<ContentBlock[]> {
  const mentions = new Map<string, string>()
  for (const text of texts) {
    for (const { path, text: token } of nativeChatTextAttachmentParts(text, true, () => true)) {
      if (path) {
        mentions.set(token, path)
      }
    }
  }
  const realRoot = mentions.size > 0 ? await realpath(root).catch(() => null) : null
  if (!realRoot) {
    return []
  }
  const links = new Map<string, ContentBlock>()
  for (const [token, path] of mentions) {
    // Punctuation after a mention belongs to the sentence unless the name itself exists.
    const trimmed = path.replace(TRAILING_PUNCTUATION, '')
    const candidates = new Set([path, trimmed])
    if (token === `@${path}`) {
      // Each mark is its own piece: a name may end inside a run, as in `報告（草稿）。`.
      const pieces = splitAtProseUrlTerminators(trimmed.slice(0, MAX_PROSE_SCAN_CHARS)).flatMap(
        (piece, index) => (index % 2 === 1 ? [...piece] : [piece])
      )
      // Longest first, so a shorter file never wins over a longer name that exists.
      for (let end = Math.min(pieces.length - 1, MAX_PROSE_CUTS); end > 0; end--) {
        const cut = pieces.slice(0, end).join('')
        candidates.add(cut).add(cut.replace(TRAILING_PUNCTUATION, ''))
      }
    }
    for (const name of candidates) {
      const target = await fileInside(realRoot, name, maxBytes)
      if (target && !links.has(target)) {
        links.set(target, { type: 'resource_link', uri: pathToFileURL(target).href, name })
      }
      if (target !== undefined) {
        break
      }
    }
  }
  return [...links.values()]
}

/** `text` with the parts of `quoted` (spans of the message's words) it holds escaped; `offset` is
 *  where `text` starts in those words. */
function escapeQuoted(
  text: string,
  offset: number,
  quoted: NonNullable<AgentJournalMessageItem['quoted']>,
  escape: (text: string) => string
): string {
  let escaped = ''
  let at = 0
  for (const [start, end] of quoted) {
    const from = Math.max(start - offset, at)
    const to = Math.min(end - offset, text.length)
    if (from < to) {
      escaped += text.slice(at, from) + escape(text.slice(from, to))
      at = to
    }
  }
  return escaped + text.slice(at)
}

export function withEscapedCommands(
  body: AgentJournalMessageItem,
  context: AgentSessionPrependedContext | undefined,
  escape: ((text: string) => string) | undefined
): AgentJournalMessageItem {
  if (!escape || (!context && !body.quoted?.length)) {
    return body
  }
  const quoted = body.quoted ?? []
  if (context && 'textChars' in context) {
    const [merged, ...rest] = body.blocks
    if (merged?.type !== 'text') {
      return body
    }
    const trail = context.trailingTextChars ?? 0
    const wordsEnd = merged.text.length - trail
    const words = merged.text.slice(context.textChars, wordsEnd)
    const text =
      escape(merged.text.slice(0, context.textChars)) +
      escapeQuoted(words, 0, quoted, escape) +
      (trail > 0 ? escape(merged.text.slice(wordsEnd)) : '')
    return { ...body, blocks: [{ ...merged, text }, ...rest] }
  }
  const lead = context?.blocks ?? 0
  const trailStart = body.blocks.length - (context?.trailingBlocks ?? 0)
  // Each of the person's text blocks starts where `messageWords` puts it: empty ones are skipped and
  // the rest joined by a line break.
  let offset = 0
  const blocks = body.blocks.map((block, index) => {
    if (block.type !== 'text' || (index >= lead && index < trailStart && !block.text)) {
      return block
    }
    if (index < lead || index >= trailStart) {
      return { ...block, text: escape(block.text) }
    }
    const text = escapeQuoted(block.text, offset, quoted, escape)
    offset += block.text.length + 1
    return { ...block, text }
  })
  return { ...body, blocks }
}

/** Ends each text block that another follows: Orca's leading/trailing context blocks with a paragraph
 *  break, as one merged block has it, and the rest with the line break the journal joins them by. */
export function separatedTextBlocks(
  blocks: ContentBlock[],
  contextBlocks: number,
  trailingBlocks = 0,
  bodyBlockCount = blocks.length
): ContentBlock[] {
  const lastText = blocks.findLastIndex((block) => block.type === 'text')
  const trailBoundary = trailingBlocks > 0 ? bodyBlockCount - trailingBlocks - 1 : bodyBlockCount
  return blocks.map((block, index) =>
    block.type === 'text' && index < lastText
      ? {
          ...block,
          text: `${block.text}${index < contextBlocks || index >= trailBoundary ? '\n\n' : '\n'}`
        }
      : block
  )
}
