import type { NativeChatMessage } from '../../../../../../shared/native-chat/native-chat-types'
import { nativeChatDirectUserTurnKeys } from '../../../../../../shared/bot-quiet-dirty-tail'
import { nativeChatAutomationTurnKeys } from '../../../../../../shared/native-chat/transcript/turns/native-chat-automation-turns'
import { nativeChatActingTurnKeys } from '../../../../../../shared/native-chat/transcript/turns/native-chat-acting-turns'
import { nativeChatUndrawnQuietAnswers } from '../../../../../../shared/native-chat/transcript/turns/native-chat-quiet-turns'
import {
  nativeChatTurnFold,
  nativeChatTurnFoldRow,
  type NativeChatTurnFold
} from '../../../../../../shared/native-chat/transcript/folding/native-chat-turn-fold'
import type { NativeChatResolvedPrompt } from '../../../../../../shared/native-chat/input/questions/native-chat-resolution-receipt'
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
  /** A later turn's undrawn answer is newer than this response. */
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
  actingTurns: ReadonlySet<string>
  directUserTurns: ReadonlySet<string>
} {
  return {
    automationTurns: nativeChatAutomationTurnKeys(messages, turnKeys),
    actingTurns: nativeChatActingTurnKeys(messages, turnKeys),
    directUserTurns: nativeChatDirectUserTurnKeys(messages, turnKeys)
  }
}

export function nativeChatFoldTranscriptRows(
  messages: readonly NativeChatMessage[],
  turnKeys: readonly (string | undefined)[],
  receipts: ReadonlyMap<string, NativeChatResolvedPrompt>,
  options: {
    botAnswers?: boolean
    directUserTurns: ReadonlySet<string>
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
      !(turnKey !== undefined && options.directUserTurns.has(turnKey))
    )
  })
  return nativeChatTurnFold({
    rows,
    settledTurnKeys: options.settledTurnKeys,
    expandedTurnKeys: options.expandedTurnKeys
  })
}

/** The bot answers that take no slot (`nativeChatUndrawnQuietAnswers`). They still answer their
 *  turns, so an earlier row must not stand in as the newest response or the side chat's fork. */
export function nativeChatUndrawnAnswerSlots(
  input: Pick<NativeChatTranscriptSlotsInput, 'botAnswers' | 'turnKeys'>,
  messages: readonly NativeChatMessage[],
  turns: {
    automationTurns: ReadonlySet<string>
    actingTurns: ReadonlySet<string>
    directUserTurns?: ReadonlySet<string>
    /** Whether each row's turn still works, as its slot reads it. */
    workingRows: readonly boolean[]
    /** The rows quiet turns hide. */
    hidden: ReadonlySet<number>
  }
): UndrawnAnswerSlots {
  if (!input.botAnswers) {
    return NO_UNDRAWN_ANSWERS
  }
  const { turnKeys } = input
  const rows = nativeChatUndrawnQuietAnswers(messages, turnKeys, {
    automationTurns: turns.automationTurns,
    actingTurns: turns.actingTurns,
    directUserTurns: turns.directUserTurns,
    working: (index) => turns.workingRows[index]!
  })
  const shown = [...rows].filter((index) => !turns.hidden.has(index))
  const row = (index: number): ForkRow => ({
    message: messages[index]!,
    turnKey: turnKeys[index],
    activeTurnIsWorking: turns.workingRows[index]!
  })
  const newestAfter = (
    slot: NativeChatMessageSlot | undefined,
    matches: (index: number) => boolean = () => true
  ): number | undefined => {
    const newest = shown.findLast(matches)
    return newest !== undefined && (slot === undefined || messages.indexOf(slot.message) < newest)
      ? newest
      : undefined
  }
  return {
    rows,
    inLaterTurn: (slot) => {
      const newest = newestAfter(slot)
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
