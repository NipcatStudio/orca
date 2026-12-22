import type { OrchestrationDb } from '../orchestration-db'
import { OrchestrationStore } from '../orchestration-store'
import type { FederationRelayDirection, FederationRelayItemRow } from '../orchestration-records'
import type { FederationRelayAcknowledgment } from '../../legacy-remote/federation-relay-report-acknowledgment'
import { PEER_RUN_PROGRESS_ID_GLOB } from '../peer-runs/peer-run-queue-sql'
import { readWorkerPresence } from '../worker-presence/worker-presence-store'
import { reconsiderWorkerRest } from '../../workers/turn-stops/worker-presence-report'

type DirectedRelayItem<Direction> = FederationRelayItemRow & { direction: Direction }

export class FederationRelayAckStore extends OrchestrationStore {
  listPendingFederationRelay<Direction extends FederationRelayDirection>(
    dispatchId: string,
    direction: Direction,
    limit = 50
  ): DirectedRelayItem<Direction>[] {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the query selects this table's rows of this direction only.
    return this.db
      .prepare(
        `SELECT * FROM federation_relay_items
       WHERE dispatch_id = ? AND direction = ? AND acked_at IS NULL
       ORDER BY sequence LIMIT ?`
      )
      .all(
        dispatchId,
        direction,
        Math.min(Math.max(limit, 1), 50)
      ) as DirectedRelayItem<Direction>[]
  }

  acknowledgeFederationRelay(params: FederationRelayAcknowledgment): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.orchestration.relayReports.settleRemoteReportsInRelayAcknowledgment(params)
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
      !this.orchestration.relayReports.hasPendingFederatedWorkerReport(params.dispatchId) &&
      hasDeferredRemoteFailurePresence(this.orchestration, params.dispatchId)
    ) {
      reconsiderWorkerRest(this.orchestration, params.dispatchId, {
        getDb: () => this.orchestration,
        isWaitingForMail: () => false,
        notify: () => {}
      })
    }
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
