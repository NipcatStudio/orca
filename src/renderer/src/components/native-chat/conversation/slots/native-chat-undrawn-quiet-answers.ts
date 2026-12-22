import type { NativeChatMessage } from '../../../../../../shared/native-chat/native-chat-types'
import { nativeChatDirectUserTurnKeys } from '#shared/bot-quiet-dirty-tail'
import { nativeChatAutomationTurnKeys } from '#shared/native-chat/transcript/turns/native-chat-automation-turns'
import {
  drawsOnlyQuietMarker,
  nativeChatUndrawnQuietAnswers
} from '../../../../../../shared/native-chat/transcript/turns/native-chat-quiet-turns'
import type { NativeChatQuietAnswers } from '#shared/native-chat/transcript/turns/native-chat-acting-turns'
import type { NativeChatLeavingTurns } from '../turns/use-native-chat-quiet-turn-leave'
import type { NativeChatMcpAppRef } from '#shared/native-chat/mcp-apps/native-chat-mcp-app'
import {
  nativeChatTurnFold,
  nativeChatTurnFoldRow,
  type NativeChatTurnFold
} from '#shared/native-chat/transcript/folding/native-chat-turn-fold'
import type { NativeChatResolvedPrompt } from '#shared/native-chat/input/questions/native-chat-resolution-receipt'
import {
  nativeChatSideChatForkPoint,
  nativeChatSlotOffersFork,
  type NativeChatSideChatForkOffer,
  type NativeChatSideChatForkPoint
} from '../../messages/actions/native-chat-side-chat-fork-point'
import type { NativeChatTranscriptSlotsInput } from './native-chat-transcript-input'
import type { NativeChatMessageSlot } from './native-chat-transcript-slots'

type ForkRow = Pick<NativeChatMessageSlot, 'message' | 'turnKey' | 'activeTurnIsWorking'>

type UndrawnAnswerSlots = {
  /** By index. */
  rows: ReadonlySet<number>
  /** A later settled turn's undrawn answer is newer than this response. */
  inLaterTurn: (slot: NativeChatMessageSlot) => boolean
  /** Where the side chat forks: through an undrawn answer that offers Fork when it is newer than
   *  `newestOffered`. */
  forkPoint: (
    newestOffered: NativeChatMessageSlot | undefined,
    offer: NativeChatSideChatForkOffer,
    working: boolean
  ) => NativeChatSideChatForkPoint
}

const NO_UNDRAWN_ANSWERS: UndrawnAnswerSlots = {
  rows: new Set(),
  inLaterTurn: () => false,
  forkPoint: (newestOffered, _offer, working) => nativeChatSideChatForkPoint(newestOffered, working)
}

export function nativeChatBotTurnSets(
  messages: readonly NativeChatMessage[],
  turnKeys: readonly (string | undefined)[]
): {
  automationTurns: ReadonlySet<string>
  directUserTurns: ReadonlySet<string>
} {
  return {
    automationTurns: nativeChatAutomationTurnKeys(messages, turnKeys),
    directUserTurns: nativeChatDirectUserTurnKeys(messages, turnKeys)
  }
}

export function nativeChatFoldTranscriptRows(
  messages: readonly NativeChatMessage[],
  turnKeys: readonly (string | undefined)[],
  receipts: ReadonlyMap<string, NativeChatResolvedPrompt>,
  options: {
    botAnswers?: boolean
    showsMcpApp?: (app: NativeChatMcpAppRef) => boolean
    directUserTurns: ReadonlySet<string>
    markerAnswers?: ReadonlyMap<number, number>
    settledTurnKeys: ReadonlySet<string>
    expandedTurnKeys: ReadonlySet<string>
  }
): NativeChatTurnFold {
  const rows = messages.map((message, index) => {
    const turnKey = turnKeys[index]
    return nativeChatTurnFoldRow(
      message,
      turnKey,
      receipts.get(message.id),
      options.botAnswers,
      options.showsMcpApp,
      !(turnKey !== undefined && options.directUserTurns.has(turnKey))
    )
  })
  return nativeChatTurnFold({
    rows,
    markerAnswers: options.markerAnswers,
    settledTurnKeys: options.settledTurnKeys,
    expandedTurnKeys: options.expandedTurnKeys
  })
}

/** The replies that take no slot (`nativeChatUndrawnQuietAnswers`, and the marker of a turn fading
 *  out). A settled one still answers its turn, so an earlier row must not stand in as the newest
 *  response or the side chat's fork. */
export function nativeChatUndrawnAnswerSlots(
  input: Pick<NativeChatTranscriptSlotsInput, 'turnKeys' | 'unfoldBotUpdates'>,
  messages: readonly NativeChatMessage[],
  turns: NativeChatQuietAnswers & {
    automationTurns: ReadonlySet<string>
    directUserTurns?: ReadonlySet<string>
    /** Whether each row's turn still works, as its slot reads it. */
    workingRows: readonly boolean[]
    /** The rows quiet turns hide. */
    hidden: ReadonlySet<number>
    /** The rows of quiet turns that still fade out, and the live line each ended under. */
    leaving: { rows: ReadonlySet<number>; lines: NativeChatLeavingTurns }
  }
): UndrawnAnswerSlots {
  const { turnKeys } = input
  const unfolded = input.unfoldBotUpdates === true
  const undrawn = nativeChatUndrawnQuietAnswers(messages, turnKeys, {
    ...turns,
    working: (index) => turns.workingRows[index]!
  })
  const leavingRows = turns.leaving.rows
  // Find brings quiet turns back as stored.
  const answers = unfolded
    ? new Set([...undrawn].filter((index) => !turns.hidden.has(index) && !leavingRows.has(index)))
    : undrawn
  // The line still discloses its thought, whose own row then draws nothing.
  const shownByLine = (index: number): boolean =>
    turns.leaving.lines.get(turnKeys[index]!)?.reasoning?.rowIds?.includes(messages[index]!.id) ===
    true
  const rows =
    leavingRows.size === 0
      ? answers
      : new Set(
          [
            ...answers,
            ...[...leavingRows].filter(
              (index) => shownByLine(index) || (!unfolded && drawsOnlyQuietMarker(messages[index]!))
            )
          ].sort((a, b) => a - b)
        )
  if (rows.size === 0) {
    return NO_UNDRAWN_ANSWERS
  }
  const shown = [...rows].filter((index) => !turns.hidden.has(index))
  const row = (index: number): ForkRow => ({
    message: messages[index]!,
    turnKey: turnKeys[index],
    activeTurnIsWorking: turns.workingRows[index]!
  })
  const newestAfter = (
    slot: NativeChatMessageSlot | undefined,
    matches: (index: number) => boolean
  ): number | undefined => {
    const newest = shown.findLast(matches)
    return newest !== undefined && (slot === undefined || messages.indexOf(slot.message) < newest)
      ? newest
      : undefined
  }
  return {
    rows,
    inLaterTurn: (slot) => {
      // A turn that is still silent, or fading out, changes nothing on an earlier response.
      const newest = newestAfter(
        slot,
        (index) => !turns.workingRows[index] && !leavingRows.has(index)
      )
      return newest !== undefined && turnKeys[newest] !== slot.turnKey
    },
    forkPoint: (newestOffered, offer, working) => {
      const newest = newestAfter(newestOffered, (index) =>
        nativeChatSlotOffersFork(row(index), offer)
      )
      return nativeChatSideChatForkPoint(
        newest === undefined ? newestOffered : row(newest),
        working
      )
    }
  }
}
