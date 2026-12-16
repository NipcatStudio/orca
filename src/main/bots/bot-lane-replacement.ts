import type { BotLane } from '../../shared/bots/bot-lanes'
import { isOrcaSessionId } from '../../shared/agent-session/identity/orca-session-address'
import { profileStateWriterFailureOutcome } from '../persistence/profile-state/writer/profile-state-writer-errors'
import type { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import { retireCoordinatorChatRuns } from '../runtime/orchestration/db/runs/retired-coordinator-runs'
import { handOverCoordinatorChatRuns } from '../runtime/orchestration/db/runs/run-coordinator-handover'
import { BotLaneReplaceDeferredError } from './bot-lane-idle-guard'
import { readSideChatRuns } from './bot-side-chat-active-runs'

export async function commitBotLaneReplacement(
  lane: BotLane,
  nextId: string,
  oldSessionId: string | null,
  handover: boolean,
  operations: {
    db: OrchestrationDb
    validate: () => void
    onBeforeSave?: () => void
    save: (lane: BotLane, expectedVersion?: number) => Promise<void>
    close: (id: string) => Promise<{ stopped: boolean; reason?: string }>
    closeCandidate?: (id: string) => Promise<{ stopped: boolean; reason?: string }>
    closeOld?: (id: string) => Promise<{ stopped: boolean; reason?: string }>
    rollbackOnRefusedClose?: boolean
    carry: (from: string, to: string) => Promise<void>
  }
): Promise<BotLane> {
  const oldId = lane.currentChatId
  const next: BotLane = {
    ...lane,
    currentChatId: nextId,
    version: lane.version + 1,
    updatedAt: Date.now()
  }
  const closeCandidate = operations.closeCandidate ?? operations.close
  let moved = false
  try {
    operations.validate()
    if (handover && oldId && isOrcaSessionId(oldId) && isOrcaSessionId(nextId)) {
      moved = handOverCoordinatorChatRuns(operations.db, oldId, nextId)
    }
    operations.onBeforeSave?.()
    await operations.save(next, lane.version)
  } catch (error) {
    // An unacknowledged commit may own the new session; preserve both until storage recovers.
    if (profileStateWriterFailureOutcome(error) === 'indeterminate') {
      throw error
    }
    if (moved && oldId && isOrcaSessionId(oldId) && isOrcaSessionId(nextId)) {
      try {
        handOverCoordinatorChatRuns(operations.db, nextId, oldId)
      } catch (rollbackError) {
        console.warn('[bots] could not roll back lane coordinator handover', rollbackError)
      }
    }
    try {
      await closeCandidate(nextId)
    } catch (closeError) {
      console.warn('[bots] could not clean up uncommitted lane session', closeError)
    }
    throw error
  }
  if (oldSessionId) {
    const closeOld = operations.closeOld ?? operations.close
    const closed = await closeOld(oldSessionId)
    if (!closed.stopped) {
      if (operations.rollbackOnRefusedClose) {
        if (oldId && isOrcaSessionId(oldId) && isOrcaSessionId(nextId)) {
          handOverCoordinatorChatRuns(operations.db, nextId, oldId)
        }
        const restored: BotLane = {
          ...next,
          currentChatId: oldId,
          version: next.version + 1,
          updatedAt: Date.now()
        }
        await operations.save(restored, next.version)
        await operations.carry(nextId, oldSessionId).catch(() => undefined)
        await closeCandidate(nextId).catch((closeError: unknown) => {
          console.warn('[bots] could not clean up rolled-back lane candidate session', closeError)
        })
        throw new BotLaneReplaceDeferredError('lane_session_busy')
      }
      throw new Error(`bot_chat_close_failed: ${closed.reason ?? 'unknown'}`)
    }
    if (oldId) {
      const keepActiveRunsProtected =
        operations.rollbackOnRefusedClose === true &&
        isOrcaSessionId(oldId) &&
        readSideChatRuns(operations.db, [oldId], false).runIds.length > 0
      if (!keepActiveRunsProtected) {
        retireCoordinatorChatRuns(operations.db, oldId)
      }
    }
    await operations.carry(oldSessionId, nextId)
  } else if (
    oldId &&
    (!operations.rollbackOnRefusedClose ||
      !isOrcaSessionId(oldId) ||
      readSideChatRuns(operations.db, [oldId], false).runIds.length === 0)
  ) {
    retireCoordinatorChatRuns(operations.db, oldId)
  }
  return next
}
