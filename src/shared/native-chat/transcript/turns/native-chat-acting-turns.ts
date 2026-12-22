import { isTextBlock, type NativeChatMessage } from '../../native-chat-types'
import {
  BOT_QUIET_MARKER,
  classifyQuietBotResult,
  isQuietBotMessageBlocks,
  isQuietBotResult,
  quietBotSaysNothingToReport,
  type QuietBotResultMatchKind
} from '../../../bot-quiet-result'
import { deriveNativeChatRowContent } from '../row-content/native-chat-row-content'
import { nativeChatBotMessageCardOf } from '../../bot-cards/native-chat-bot-card-kind'

// The orca and gh invocations that post where someone else reads them.
const POSTS =
  /(?:\borca(?:-dev|-ide)?\}?"?\s+(?:slack\s+(?:post|attach)|bot\s+reply|linear\s+(?:comment|create|save-issue))|\bgh\s+(?:pr|issue)\s+(?:comment|review|create))\b/

function toolCommand(input: unknown): string {
  const command =
    typeof input === 'object' && input !== null && 'command' in input ? input.command : input
  return Array.isArray(command) ? command.join(' ') : typeof command === 'string' ? command : ''
}

/** Words or an image: what the bot showed, wherever the marker sits around it. */
function rowSays(message: NativeChatMessage): boolean {
  if (message.role !== 'assistant') {
    return false
  }
  if (message.blocks.some((block) => block.type === 'image-ref')) {
    return true
  }
  return (
    message.blocks.some((block) => block.type === 'text' && block.text.trim()) &&
    !isQuietBotMessageBlocks(message.blocks)
  )
}

function rowActs(message: NativeChatMessage): boolean {
  return (
    rowSays(message) ||
    message.botItemNote?.by === 'bot' ||
    message.agentStart === true ||
    message.automationSaved !== undefined ||
    nativeChatBotMessageCardOf(message) !== null ||
    message.blocks.some(
      (block) =>
        block.type === 'tool-call' &&
        block.state !== 'failed' &&
        POSTS.test(toolCommand(block.input))
    )
  )
}

/** The quiet turns where the bot said or showed something, or did something others see: changed an
 *  item, started a worker, saved an automation or posted to a source. Its quiet result there is not
 *  "nothing to report". */
export function nativeChatActingTurnKeys(
  rows: readonly NativeChatMessage[],
  turnKeys: readonly (string | undefined)[]
): ReadonlySet<string> {
  const quiet = new Set(
    rows.flatMap((message, index) => {
      const key = turnKeys[index]
      const ended =
        message.role === 'assistant' &&
        (isQuietBotMessageBlocks(message.blocks) ||
          message.blocks.some((block) => block.type === 'text' && isQuietBotResult(block.text)))
      return key !== undefined && ended ? [key] : []
    })
  )
  if (quiet.size === 0) {
    return quiet
  }
  return new Set(
    rows.flatMap((message, index) => {
      const key = turnKeys[index]
      return key !== undefined && quiet.has(key) && rowActs(message) ? [key] : []
    })
  )
}

const markerOnlyRows = new WeakMap<NativeChatMessage, QuietBotResultMatchKind | null>()

function deriveQuietMarkerKind(message: NativeChatMessage): QuietBotResultMatchKind | null {
  if (
    message.role !== 'assistant' ||
    !message.blocks.some((block) => isTextBlock(block) && block.text.includes(BOT_QUIET_MARKER))
  ) {
    return null
  }
  const content = deriveNativeChatRowContent(message.blocks)
  return !content.hasImages &&
    content.tools.length === 0 &&
    content.subagentGroups.length === 0 &&
    content.backgroundTasks.length === 0
    ? classifyQuietBotResult(content.markdown)
    : null
}

/** Whether an assistant row draws only a quiet marker (respecting direct-user dirty-tail gating). */
export function nativeChatDrawsOnlyQuietMarker(
  message: NativeChatMessage,
  allowDirtyTail: boolean
): boolean {
  let kind = markerOnlyRows.get(message)
  if (kind === undefined) {
    kind = deriveQuietMarkerKind(message)
    markerOnlyRows.set(message, kind)
  }
  return kind !== null && (allowDirtyTail || kind === 'strict')
}

const NO_ROWS: ReadonlySet<number> = new Set()

/** Marker-only bot answers take no row, so they never split a tool run; a settled turn's last may
 *  still read "Nothing to report". */
export function nativeChatUndrawnQuietAnswers(
  rows: readonly NativeChatMessage[],
  turnKeys: readonly (string | undefined)[],
  turns: {
    automationTurns: ReadonlySet<string>
    actingTurns: ReadonlySet<string>
    directUserTurns?: ReadonlySet<string>
    working: (index: number) => boolean
  }
): ReadonlySet<number> {
  const markerOnly: number[] = []
  for (let index = 0; index < rows.length; index += 1) {
    const turnKey = turnKeys[index]
    if (
      nativeChatDrawsOnlyQuietMarker(
        rows[index]!,
        !(turnKey !== undefined && turns.directUserTurns?.has(turnKey))
      )
    ) {
      markerOnly.push(index)
    }
  }
  if (markerOnly.length === 0) {
    return NO_ROWS
  }
  const lastByTurn = new Map(markerOnly.map((index) => [turnKeys[index], index]))
  return new Set(
    markerOnly.filter((index) => {
      const turnKey = turnKeys[index]
      const endsSettledTurn = !turns.working(index) && lastByTurn.get(turnKey) === index
      const nothingToReport = quietBotSaysNothingToReport({
        inAutomationTurn: turnKey !== undefined && turns.automationTurns.has(turnKey),
        inActingTurn: turnKey !== undefined && turns.actingTurns.has(turnKey)
      })
      return !(endsSettledTurn && nothingToReport)
    })
  )
}
