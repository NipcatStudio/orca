import type { FederationRelayDirection, FederationRelayItemRow } from '../orchestration-records'
import type { FederationRelayAcknowledgment } from '../../legacy-remote/federation-relay-report-acknowledgment'
import type { OrchestrationDb } from '../orchestration-db'
import { PEER_RUN_PROGRESS_ID_GLOB } from '../peer-runs/peer-run-queue-sql'
import { readWorkerPresence } from '../worker-presence/worker-presence-store'
import { reconsiderWorkerRest } from '../../workers/turn-stops/worker-presence-report'

export function listPendingFederationRelay(
  this: OrchestrationDb,
  dispatchId: string,
  direction: FederationRelayDirection,
  limit = 50
): FederationRelayItemRow[] {
  return this.db
    .prepare(
      `SELECT * FROM federation_relay_items
       WHERE dispatch_id = ? AND direction = ? AND acked_at IS NULL
       ORDER BY sequence LIMIT ?`
    )
    .all(dispatchId, direction, Math.min(Math.max(limit, 1), 50)) as FederationRelayItemRow[]
}

export function acknowledgeFederationRelay(
  this: OrchestrationDb,
  params: FederationRelayAcknowledgment
): void {
  this.db.exec('BEGIN IMMEDIATE')
  try {
    this.settleRemoteReportsInRelayAcknowledgment(params)
    if (params.direction === 'to_home') {
      // A pending snapshot's replacement has a newer sequence, so an older ACK leaves it queued.
      this.db
        .prepare(
          `DELETE FROM federation_relay_items
           WHERE dispatch_id = ? AND direction = 'to_home' AND acked_at IS NULL AND sequence <= ?
             AND kind = 'worker_state' AND message_id GLOB '${PEER_RUN_PROGRESS_ID_GLOB}'`
        )
        .run(params.dispatchId, params.throughSequence)
    }
    this.db
      .prepare(
        `UPDATE federation_relay_items SET acked_at = datetime('now')
         WHERE dispatch_id = ? AND direction = ? AND acked_at IS NULL AND sequence <= ?`
      )
      .run(params.dispatchId, params.direction, params.throughSequence)
    this.db.exec('COMMIT')
  } catch (error) {
    this.db.exec('ROLLBACK')
    throw error
  }
  if (
    params.direction === 'to_home' &&
    !this.hasPendingFederatedWorkerReport(params.dispatchId) &&
    hasDeferredRemoteFailurePresence(this, params.dispatchId)
  ) {
    reconsiderWorkerRest(this, params.dispatchId, {
      getDb: () => this,
      isWaitingForMail: () => false,
      notify: () => {}
    })
  }
}

function hasDeferredRemoteFailurePresence(db: OrchestrationDb, dispatchId: string): boolean {
  const row = readWorkerPresence(db, dispatchId)
  if (!row?.report) {
    return false
  }
  if (row.presence === 'gone') {
    return true
  }
  try {
    const parsed: unknown = JSON.parse(row.report)
    return Boolean(
      parsed && typeof parsed === 'object' && 'reason' in parsed && parsed.reason !== 'finished'
    )
  } catch {
    return false
  }
}

export type FederationRelayAckMethods = {
  listPendingFederationRelay: typeof listPendingFederationRelay
  acknowledgeFederationRelay: typeof acknowledgeFederationRelay
}

export function attachFederationRelayAck(ctor: { prototype: object }): void {
  Object.assign(ctor.prototype, {
    listPendingFederationRelay,
    acknowledgeFederationRelay
  })
}
