import { afterEach, describe, expect, it, vi } from 'vitest'
import { ORCHESTRATION_FEDERATION_LIFECYCLE_SETTLEMENT_PROTOCOL_VERSION } from '#shared/orchestration/orchestration-runtime-capabilities'
import { OrchestrationDb } from '../../db/orchestration-db'
import '../../db/contract-constants'
import '../../db/dispatch-row-writer'
import { observeRemoteWorkerExit } from '../lifecycle/worker-exit-observation'
import { isDispatchSettledByWorkerDone } from './worker-done-settled-guard'
import { observeWorker } from './worker-presence-report'

const HOST_SCOPE = JSON.stringify({ kind: 'local', hostId: 'local' })
const PANE_KEY = 'tab_remote:33333333-3333-4333-8333-333333333333'
const INCARNATION = 'pty_remote@@1:inc-1'
const HANDLE = 'term_remote_worker'

function createRemoteAttachment(db: OrchestrationDb, dispatchId: string) {
  db.remoteAttachments.createRemoteDispatchAttachment({
    runId: 'run-home',
    dispatchId,
    taskId: `task_${dispatchId}`,
    homePeerFingerprint: 'home_peer',
    protocolVersion: ORCHESTRATION_FEDERATION_LIFECYCLE_SETTLEMENT_PROTOCOL_VERSION,
    runtimeEpoch: 'rt-1',
    mutationReceipt: {
      callerFingerprint: 'home_peer',
      requestId: `req_${dispatchId}`,
      method: 'orchestration.federationAttachStart',
      payloadHash: `hash_${dispatchId}`
    }
  })
  db.remoteAuthority.prepareRemoteAttachmentAuthority({
    dispatchId,
    paneKey: PANE_KEY,
    processIncarnation: INCARNATION,
    worktreeId: 'repo::remote-wt',
    terminalHandle: HANDLE,
    setupState: 'not_applicable',
    effects: [],
    hostScope: HOST_SCOPE,
    terminalOwnership: 'created'
  })
  db.remoteAuthority.markRemoteAttachmentReady(dispatchId)
  return db.remoteAttachments.getRemoteDispatchAttachment(dispatchId)!
}

describe('isDispatchSettledByWorkerDone remote non-terminal ACK vs authoritative terminal settlement', () => {
  let db: OrchestrationDb | null = null

  afterEach(() => {
    db?.close()
    db = null
  })

  it('defers stop reports while worker_done awaits ACK, resumes and flushes failure reports after a non-terminal ACK, and mutes late teardown only after terminal settlement', () => {
    db = new OrchestrationDb(':memory:')
    const dispatchId = 'ctx_remote_non_terminal_ack'
    const attachment = createRemoteAttachment(db, dispatchId)
    const reportDeps = {
      getDb: () => db,
      isWaitingForMail: () => false,
      notify: vi.fn()
    }

    // 1. Remote worker enqueues worker_done (to_home, sequence 1, acked_at IS NULL).
    const queuedDone = db.relayQueue.enqueueFederationRelay({
      dispatchId,
      direction: 'to_home',
      kind: 'worker_done',
      messageId: 'msg_done_1',
      payload: JSON.stringify({ payload: JSON.stringify({ outcome: 'succeeded' }) })
    })
    expect(db.relayReports.hasPendingFederatedWorkerReport(dispatchId)).toBe(true)
    expect(isDispatchSettledByWorkerDone(db, { kind: 'remote', attachment })).toBe(false)

    // 2. While worker_done is unacknowledged in flight, an errored turn stop is deferred (not permanently discarded).
    const sentWhilePending = observeWorker(
      db,
      { kind: 'remote', attachment },
      {
        presence: 'at-rest',
        fence: 'turn-err-1',
        legacyStopKey: 'err-1',
        rest: {
          from: HANDLE,
          reason: 'errored',
          lastOutput: 'fatal provider error',
          requestError: { text: 'Provider crashed', facts: { stopReason: 'errored' } }
        }
      },
      reportDeps
    )
    expect(sentWhilePending).toBe(false)
    expect(
      db.relayAcks
        .listPendingFederationRelay(dispatchId, 'to_home')
        .filter((item) => item.kind === 'escalation')
    ).toHaveLength(0)

    // 3. Home sends a NON-TERMINAL / REJECTED ACK (only { sequence }, no terminal outcome).
    db.relayAcks.acknowledgeFederationRelay({
      dispatchId,
      direction: 'to_home',
      throughSequence: queuedDone.sequence,
      settleRemoteReports: [{ sequence: queuedDone.sequence }]
    })
    expect(db.relayReports.hasPendingFederatedWorkerReport(dispatchId)).toBe(false)
    expect(isDispatchSettledByWorkerDone(db, { kind: 'remote', attachment })).toBe(false)

    // Deferred errored stop report MUST flush immediately upon non-terminal ACK!
    const flushedAfterReject = db.relayAcks
      .listPendingFederationRelay(dispatchId, 'to_home')
      .filter((item) => item.kind === 'escalation')
    expect(flushedAfterReject).toHaveLength(1)
    expect(flushedAfterReject[0]?.payload).toContain('Provider crashed')

    // 4. Subsequent new errored turn stop AFTER a non-terminal ACK MUST also report normally.
    const sentSubsequentError = observeWorker(
      db,
      { kind: 'remote', attachment },
      {
        presence: 'at-rest',
        fence: 'turn-err-2',
        legacyStopKey: 'err-2',
        rest: {
          from: HANDLE,
          reason: 'errored',
          lastOutput: 'second failure',
          requestError: { text: 'Second provider failure', facts: { stopReason: 'errored' } }
        }
      },
      reportDeps
    )
    expect(sentSubsequentError).toBe(true)
    const pendingEscalations = db.relayAcks
      .listPendingFederationRelay(dispatchId, 'to_home')
      .filter((item) => item.kind === 'escalation')
    expect(pendingEscalations).toHaveLength(2)

    // 5. Once a second worker_done is acknowledged with a TERMINAL outcome ('succeeded'), late process exit is muted.
    const secondDone = db.relayQueue.enqueueFederationRelay({
      dispatchId,
      direction: 'to_home',
      kind: 'worker_done',
      messageId: 'msg_done_2',
      payload: JSON.stringify({ payload: JSON.stringify({ outcome: 'succeeded' }) })
    })
    db.relayAcks.acknowledgeFederationRelay({
      dispatchId,
      direction: 'to_home',
      throughSequence: secondDone.sequence,
      settleRemoteReports: [{ sequence: secondDone.sequence, outcome: 'succeeded' }]
    })
    expect(isDispatchSettledByWorkerDone(db, { kind: 'remote', attachment })).toBe(true)

    observeRemoteWorkerExit(
      db,
      {
        handle: HANDLE,
        paneKey: PANE_KEY,
        processIncarnation: INCARNATION,
        gone: { reason: 'exited', cause: 'exit code 143', lastOutput: undefined }
      },
      reportDeps
    )
    expect(db.relayAcks.listPendingFederationRelay(dispatchId, 'to_home')).toEqual([])
  })
})
