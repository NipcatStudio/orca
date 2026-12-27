import { BoundedMap } from '#shared/collections/bounded-map'
import type { BotWorkCheck } from './work/bot-work-types'
import type { NipcatBotFocusPolicy, NipcatFocusSnapshot } from './nipcat-bot-focus-policy'

const WORK_NOTE_MEMO_MAX = 500

export type BotWorkTurnNoteDetail =
  | { kind: 'note'; text: string; fingerprint: string }
  | { kind: 'empty' }
  | { kind: 'timed-out' }

export type NipcatWorkNoteDelivery = Readonly<{
  sessionId: string
  messageId?: string
  fingerprint: string
  generation: number
}>

type ConfirmedWorkNote = Readonly<{
  fingerprint: string
  generation: number
  messageId?: string
}>

export type NipcatWorkNoteGate = {
  prepare: (
    sessionId: string,
    detail: BotWorkTurnNoteDetail,
    snapshot: NipcatFocusSnapshot,
    messageId?: string
  ) => { text: string | null; delivery: NipcatWorkNoteDelivery | null }
  commit: (delivery: NipcatWorkNoteDelivery | null) => void
  uncertain: (sessionId: string) => void
  unrun: (sessionId: string, messageId?: string) => void
  invalidate: (sessionId: string) => void
  invalidateAll: () => void
  dispose: () => void
}

export function botWorkTurnNoteFingerprint(
  checked: Pick<BotWorkCheck, 'row' | 'worker'>,
  renderedNote: string
): string {
  return JSON.stringify([
    checked.row.address.source,
    checked.row.address.externalId,
    checked.worker?.dispatchId ?? checked.row.dispatchId,
    renderedNote
  ])
}

/** Delivery-receipt-backed work-note deduplicator: never commits on read, only on confirmed delivery. */
export function createNipcatWorkNoteGate(policy: NipcatBotFocusPolicy): NipcatWorkNoteGate {
  const confirmed = new BoundedMap<string, ConfirmedWorkNote>({ maxEntries: WORK_NOTE_MEMO_MAX })
  const sessionGenerations = new BoundedMap<string, number>({ maxEntries: WORK_NOTE_MEMO_MAX })
  let globalGeneration = 0

  const generationOf = (sessionId: string): number =>
    globalGeneration + (sessionGenerations.get(sessionId) ?? 0)

  const invalidateAll = (): void => {
    globalGeneration += 1
    confirmed.clear()
  }

  const invalidate = (sessionId: string): void => {
    sessionGenerations.set(sessionId, (sessionGenerations.get(sessionId) ?? 0) + 1)
    confirmed.delete(sessionId)
  }

  const unsubscribe = policy.onChange(() => {
    invalidateAll()
  })

  return {
    prepare: (sessionId, detail, snapshot, messageId) => {
      if (!snapshot.enabled) {
        return { text: detail.kind === 'note' ? detail.text : null, delivery: null }
      }
      if (detail.kind === 'timed-out') {
        return { text: null, delivery: null }
      }
      if (detail.kind === 'empty') {
        confirmed.delete(sessionId)
        return { text: null, delivery: null }
      }
      const generation = generationOf(sessionId)
      const prev = confirmed.get(sessionId)
      if (prev && prev.generation === generation && prev.fingerprint === detail.fingerprint) {
        return { text: null, delivery: null }
      }
      return {
        text: detail.text,
        delivery: {
          sessionId,
          ...(messageId !== undefined ? { messageId } : {}),
          fingerprint: detail.fingerprint,
          generation
        }
      }
    },
    commit: (delivery) => {
      if (!delivery || generationOf(delivery.sessionId) !== delivery.generation) {
        return
      }
      confirmed.set(delivery.sessionId, {
        fingerprint: delivery.fingerprint,
        generation: delivery.generation,
        ...(delivery.messageId !== undefined ? { messageId: delivery.messageId } : {})
      })
    },
    uncertain: (sessionId) => {
      confirmed.delete(sessionId)
    },
    unrun: (sessionId, messageId) => {
      const prev = confirmed.get(sessionId)
      if (prev && (messageId === undefined || prev.messageId === messageId)) {
        confirmed.delete(sessionId)
      }
    },
    invalidate,
    invalidateAll,
    dispose: unsubscribe
  }
}
