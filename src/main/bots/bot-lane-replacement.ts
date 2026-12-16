import type { BotLane } from '../../shared/bots/bot-lanes'
import { isOrcaSessionId } from '../../shared/agent-session/identity/orca-session-address'
import type { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import { handOverCoordinatorChatRuns } from '../runtime/orchestration/db/runs/run-coordinator-handover'
import { retireCoordinatorChatRuns } from '../runtime/orchestration/db/runs/retired-coordinator-runs'
import { profileStateWriterFailureOutcome } from '../persistence/profile-state/writer/profile-state-writer-errors'

export async function commitBotLaneReplacement(
  lane: BotLane,
  nextId: string,
  oldSessionId: string | null,
  handover: boolean,
  operations: {
    db: OrchestrationDb
    validate: () => void
    save: (lane: BotLane) => Promise<void>
    close: (id: string) => Promise<{ stopped: boolean; reason?: string }>
    carry: (from: string, to: string) => Promise<void>
    oldAlreadyClosed?: boolean
  }
): Promise<BotLane> {
  const oldId = lane.currentChatId
  const next = { ...lane, currentChatId: nextId, version: lane.version + 1, updatedAt: Date.now() }
  let moved = false
  try {
    operations.validate()
    if (handover && oldId && isOrcaSessionId(oldId) && isOrcaSessionId(nextId)) {
      moved = handOverCoordinatorChatRuns(operations.db, oldId, nextId)
    }
    await operations.save(next)
  } catch (error) {
    // An unacknowledged commit may own the new session; preserve both until storage recovers.
    if (profileStateWriterFailureOutcome(error) === 'indeterminate') {
      throw error
    }
    const failures: unknown[] = [error]
    try {
      if (moved && oldId && isOrcaSessionId(oldId) && isOrcaSessionId(nextId)) {
        handOverCoordinatorChatRuns(operations.db, nextId, oldId)
      }
    } catch (rollbackError) {
      failures.push(rollbackError)
    }
    const closed = await operations.close(nextId)
    if (!closed.stopped) {
      throw new AggregateError(failures, `lane_orphan_close_failed: ${closed.reason ?? 'unknown'}`)
    }
    if (failures.length > 1) {
      throw new AggregateError(failures, 'lane_handover_rollback_failed')
    }
    throw error
  }
  if (oldSessionId) {
    if (!operations.oldAlreadyClosed) {
      const closed = await operations.close(oldSessionId)
      if (!closed.stopped) {
        throw new Error(`bot_chat_close_failed: ${closed.reason ?? 'unknown'}`)
      }
    }
    if (oldId) {
      retireCoordinatorChatRuns(operations.db, oldId)
    }
    await operations.carry(oldSessionId, nextId)
  }
  return next
}
