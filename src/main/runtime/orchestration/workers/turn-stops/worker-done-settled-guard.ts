import type { OrchestrationDb } from '../../db/orchestration-db'
import { shortHash } from '../../db/messages/short-hash'
import type {
  DispatchContextRow,
  RemoteDispatchAttachmentRow
} from '../../db/orchestration-records'

export type WorkerTurnStopDispatch =
  | { kind: 'local'; dispatch: DispatchContextRow }
  | { kind: 'remote'; attachment: Pick<RemoteDispatchAttachmentRow, 'dispatch_id' | 'task_id'> }

export function workerTurnStopDispatchId(target: WorkerTurnStopDispatch): string {
  return target.kind === 'local' ? target.dispatch.id : target.attachment.dispatch_id
}

const FAILED_LEAD_FENCE_PREFIX = 'failed-lead:'

export function failedLeadTurnFence(since: number): string {
  return `${FAILED_LEAD_FENCE_PREFIX}${since}`
}

export function isFailedLeadTurnFence(fence: string | null): fence is string {
  return fence?.startsWith(FAILED_LEAD_FENCE_PREFIX) === true
}

export function stopReportId(dispatchId: string, stopKey: string): string {
  return `msg_stop_${shortHash([dispatchId, stopKey])}`
}

export function presenceReportId(dispatchId: string, generation: number): string {
  return `msg_rest_${shortHash([dispatchId, generation])}`
}

export function approvalReportId(dispatchId: string, approvalId: string): string {
  return stopReportId(dispatchId, `approval:${approvalId}`)
}

type SettledTarget =
  | { kind: 'local'; dispatch: Pick<DispatchContextRow, 'id'> }
  | { kind: 'remote'; attachment: Pick<RemoteDispatchAttachmentRow, 'dispatch_id'> }

/** True when `worker_done` already settled (or queued settlement for) this Dispatch, so late
 *  process/terminal teardown signals must not emit a secondary false escalation. */
export function isDispatchSettledByWorkerDone(db: OrchestrationDb, target: SettledTarget): boolean {
  const dispatchId = target.kind === 'local' ? target.dispatch.id : target.attachment.dispatch_id
  if (target.kind === 'remote') {
    if (db.hasPendingFederatedWorkerReport(dispatchId)) {
      return true
    }
    return (
      db.db
        .prepare(
          "SELECT 1 FROM federation_relay_items WHERE dispatch_id = ? AND direction = 'to_home' AND kind = 'worker_done' LIMIT 1"
        )
        .get(dispatchId) !== undefined
    )
  }
  const current = db.getDispatchContextById(dispatchId)
  if (current?.status === 'completed') {
    return true
  }
  if (db.getWorkerDispatch?.(dispatchId)?.state === 'succeeded') {
    return true
  }
  if (
    db.db
      .prepare(
        "SELECT 1 FROM attempt_observation_facts WHERE dispatch_id = ? AND facet = 'worker_report' LIMIT 1"
      )
      .get(dispatchId) !== undefined
  ) {
    return true
  }
  return (
    db.db
      .prepare(
        `SELECT 1 FROM messages
          WHERE type = 'worker_done'
            AND json_valid(payload)
            AND json_extract(payload, '$.dispatchId') = ?
            AND json_extract(payload, '$._orcaLifecycleRejection') IS NULL
          LIMIT 1`
      )
      .get(dispatchId) !== undefined
  )
}
