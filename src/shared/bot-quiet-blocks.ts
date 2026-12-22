import {
  isStreamingDirtyTailBookendPrefix,
  type QuietBotResultOptions
} from './bot-quiet-dirty-tail'
import { isTextBlock, type NativeChatBlock } from './native-chat/native-chat-types'
import {
  isExactQuietMarker,
  isQuietBotResult,
  quietBotAnswer,
  quietBotSaysNothingToReport,
  withoutLeadingQuietMarker,
  type QuietBotAnswerRow
} from './bot-quiet-result'

function nonEmptyTextParts(blocks: readonly NativeChatBlock[]): string[] {
  return blocks.flatMap((block) => (isTextBlock(block) && block.text.trim() ? [block.text] : []))
}

function isWholePartsQuiet(parts: readonly string[], options?: QuietBotResultOptions): boolean {
  return (
    parts.length > 0 &&
    (isQuietBotResult(parts.join('\n'), options) ||
      (parts.length > 1 && isQuietBotResult(parts.join(''), options)))
  )
}

function isWholePartsStreamingPrefix(parts: readonly string[]): boolean {
  return (
    parts.length > 0 &&
    (isStreamingDirtyTailBookendPrefix(parts.join('\n')) ||
      (parts.length > 1 && isStreamingDirtyTailBookendPrefix(parts.join(''))))
  )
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
  const parts = nonEmptyTextParts(blocks)
  return (
    parts.length > 0 &&
    (isWholePartsQuiet(parts, options) || parts.every((text) => isQuietBotResult(text, options)))
  )
}

/** Keep block order and identity for mobile's paced prose and attachments. */
export function quietBotAnswerBlocks(
  blocks: NativeChatBlock[],
  row: QuietBotAnswerRow
): { blocks: NativeChatBlock[]; nothingToReport: boolean } {
  const hasText = (block: NativeChatBlock) => isTextBlock(block) && Boolean(block.text.trim())
  if (!row.botAnswer) {
    const texts = blocks.filter(isTextBlock).filter(hasText)
    if (texts.length !== 1 || !isExactQuietMarker(texts[0]!.text)) {
      return { blocks, nothingToReport: false }
    }
  }
  const allowDirtyTail = row.botAnswer && row.allowDirtyTail !== false
  const options: QuietBotResultOptions = { allowDirtyTail }
  const parts = nonEmptyTextParts(blocks)
  if (parts.length === 0) {
    return { blocks, nothingToReport: false }
  }
  if (
    isWholePartsQuiet(parts, options) ||
    (row.streaming && allowDirtyTail && isWholePartsStreamingPrefix(parts))
  ) {
    return {
      blocks: blocks.filter((block) => !hasText(block)),
      nothingToReport: !row.streaming && quietBotSaysNothingToReport(row)
    }
  }
  const hasMarker = (block: NativeChatBlock) =>
    isTextBlock(block) && isQuietBotResult(block.text, options)
  const firstText = blocks.findIndex(hasText)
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
    first === last ? firstBlock.text : withoutLeadingQuietMarker(firstBlock.text, allowDirtyTail)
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
