import { AsyncLocalStorage } from 'node:async_hooks'
import type { BotWorkRecord } from './work/bot-work-record'
import type { botStructuredSessionWiring } from './chats/bot-structured-session-wiring'
import {
  runWithNipcatBotFocus,
  type NipcatBotFocusPolicy,
  type NipcatFocusSnapshot
} from './nipcat-bot-focus-policy'
import type { NipcatWorkNoteDelivery, NipcatWorkNoteGate } from './nipcat-bot-work-note'

type TurnWorkSlot = {
  snapshot: NipcatFocusSnapshot
  messageId?: string
  delivery: NipcatWorkNoteDelivery | null
}

const activeTurnWorkSlot = new AsyncLocalStorage<TurnWorkSlot>()

export type FocusAwareBotWork = Pick<BotWorkRecord, 'turnNote' | 'handedOver' | 'turnEnded'> & {
  readTurnNoteDetail?: BotWorkRecord['readTurnNoteDetail']
  forget?: (sessionId: string) => Promise<boolean>
}

/** Wraps BotWorkRecord's turnNote with delivery-gated deduplication while keeping OFF 100% native. */
export function decorateBotWorkForFocus<W extends FocusAwareBotWork>(
  work: W,
  gate: NipcatWorkNoteGate,
  policy: NipcatBotFocusPolicy
): FocusAwareBotWork {
  return {
    handedOver: (sessionId, message) => work.handedOver(sessionId, message),
    turnEnded: (sessionId) => work.turnEnded(sessionId),
    turnNote: async (sessionId, message, choices) => {
      const slot = activeTurnWorkSlot.getStore()
      const snapshot = slot?.snapshot ?? policy.snapshot()
      if (!snapshot.enabled || !work.readTurnNoteDetail) {
        return work.turnNote(sessionId, message, choices)
      }
      const detail = await work.readTurnNoteDetail(sessionId, message, choices)
      const prepared = gate.prepare(sessionId, detail, snapshot, slot?.messageId)
      if (slot) {
        slot.delivery = prepared.delivery
      }
      return prepared.text
    },
    ...(work.readTurnNoteDetail
      ? {
          readTurnNoteDetail: (...args) => work.readTurnNoteDetail!(...args)
        }
      : {}),
    ...(work.forget
      ? {
          forget: async (sessionId: string) => {
            gate.invalidate(sessionId)
            return work.forget!(sessionId)
          }
        }
      : {})
  }
}

type WiredBotDeps = ReturnType<typeof botStructuredSessionWiring>

/** Decorates botStructuredSessionWiring outputs outside upstream wiring so D03/D04 stay 0-diff. */
export function decorateBotSessionHostDeps<D extends WiredBotDeps>(
  botDeps: D,
  options: { policy: NipcatBotFocusPolicy; workGate: NipcatWorkNoteGate }
): D {
  const { policy, workGate } = options
  const originalContext = botDeps.turnContext
  const onProviderSwitched: WiredBotDeps['onProviderSwitched'] = (record, ...args) => {
    workGate.invalidate(record.sessionId)
    return botDeps.onProviderSwitched(record, ...args)
  }
  onProviderSwitched.isOwnerHomeSwitch = botDeps.onProviderSwitched.isOwnerHomeSwitch
  onProviderSwitched.ownerHomeSwitchKey = botDeps.onProviderSwitched.ownerHomeSwitchKey
  return {
    ...botDeps,
    resolveSessionInstructions: async (record, launchDirectory, linkedSkills, eachStart) => {
      if (!record.providerHandleChain.length || eachStart) {
        workGate.invalidate(record.sessionId)
      }
      return runWithNipcatBotFocus(policy.snapshot(), () =>
        botDeps.resolveSessionInstructions(record, launchDirectory, linkedSkills, eachStart)
      )
    },
    onContextCleared: (record, clearedAt) => {
      workGate.invalidate(record.sessionId)
      return botDeps.onContextCleared(record, clearedAt)
    },
    onProviderSwitched,
    turnContext: {
      ...originalContext,
      plan: async (sessionId, message, held, id) => {
        const snapshot = policy.snapshot()
        const slot: TurnWorkSlot = {
          snapshot,
          ...(id !== undefined ? { messageId: id } : {}),
          delivery: null
        }
        const plan = await runWithNipcatBotFocus(snapshot, () =>
          activeTurnWorkSlot.run(slot, () => originalContext.plan(sessionId, message, held, id))
        )
        if (!plan) {
          return null
        }
        const delivery = slot.delivery
        return {
          ...plan,
          given: (receipt) => {
            plan.given(receipt)
            if (delivery) {
              workGate.commit(delivery)
            }
          },
          uncertain: () => {
            workGate.uncertain(sessionId)
            return plan.uncertain?.()
          }
        }
      },
      launchUpdate: async (sessionId, message, held, id) =>
        runWithNipcatBotFocus(
          policy.snapshot(),
          () => originalContext.launchUpdate?.(sessionId, message, held, id) ?? null
        ),
      compacted: (sessionId, held) => {
        workGate.invalidate(sessionId)
        return originalContext.compacted?.(sessionId, held)
      },
      unrun: (sessionId, messageId) => {
        workGate.unrun(sessionId, messageId)
        return originalContext.unrun?.(sessionId, messageId)
      },
      providerDisconnected: (sessionId) => {
        workGate.invalidate(sessionId)
        return originalContext.providerDisconnected?.(sessionId)
      },
      dispose: () => {
        workGate.dispose()
        originalContext.dispose?.()
      }
    }
  }
}
