import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { OrchestrationDb } from '../db/orchestration-db'
import { openRemoteRunLink } from '../db/remote-owned/remote-run-links'
import { adoptRemoteAttempt, reserveRemotePlacement } from '../db/remote-owned/remote-placements'
import '../db/contract-constants'
import '../db/messages/mailbox-routing-page'
import '../db/dispatch-row-writer'
import '../db/attempt-outcome-projection'
import { locateOrchestrationParty } from './orchestration-party-location'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('locates a starting worker at its placed terminal before hand-over binds its assignee', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-party-location-'))
  dirs.push(dir)
  const db = new OrchestrationDb(join(dir, 'orchestration.db'))
  const task = db.createTask({ runId: 'run_legacy_local', spec: 'slow start' })
  const { dispatch } = db.createStartingWorkerDispatch({
    creator: { kind: 'system' },
    maxDepth: Number.MAX_SAFE_INTEGER,
    taskId: task.id,
    startOptions: {}
  })
  db.recordWorkerStage({
    dispatchId: dispatch.id,
    stage: 'terminal_readying',
    worktreeId: 'repo::worker',
    terminalHandle: 'term_starting'
  })
  const locate = () =>
    locateOrchestrationParty(`dispatch:${dispatch.id}`, {
      db,
      records: null,
      terminalPaneKey: (handle) => (handle === 'term_starting' ? 'tab_1:pane' : null),
      terminalHandleForPaneKey: () => null
    })
  expect(locate()).toEqual({ location: { kind: 'terminal', handle: 'term_starting' } })
  // A start that failed before hand-over never ran there, so the placed terminal no longer names it.
  db.failWorkerStart(dispatch.id, 'agent_readiness', 'never ready')
  expect(locate()).toEqual({ location: null })
  db.close()
})

it('includes pairedServerRuntimeId for a remote-owned dispatch when known locally', () => {
  const db = new OrchestrationDb(':memory:')
  const run = db.createRun({
    objective: 'remote worker',
    coordinatorHandle: null,
    coordinatorPaneKey: null
  })
  const link = openRemoteRunLink(db, run.id, {
    environmentId: 'env_remote',
    name: 'Remote',
    peerFingerprint: 'fp_remote',
    homePeerFingerprint: 'fp_home',
    pairingRevision: 1
  })
  const taskId = 'task_remote123456'
  const dispatchId = 'ctx_remote123456'
  reserveRemotePlacement(db, {
    link,
    taskId,
    requestKey: 'req_1',
    create: { spec: 'work' },
    creator: { kind: 'system' }
  })
  adoptRemoteAttempt(db, link, { taskId, dispatchId })

  expect(
    locateOrchestrationParty(`dispatch:${dispatchId}`, {
      db,
      records: null,
      terminalPaneKey: () => null,
      terminalHandleForPaneKey: () => null,
      pairedServerRuntimeId: (envId) => (envId === 'env_remote' ? 'rt_remote' : null)
    })
  ).toEqual({
    location: null,
    pairedServer: 'env_remote',
    pairedServerRuntimeId: 'rt_remote'
  })

  expect(
    locateOrchestrationParty(`dispatch:${dispatchId}`, {
      db,
      records: null,
      terminalPaneKey: () => null,
      terminalHandleForPaneKey: () => null,
      pairedServerRuntimeId: () => '   '
    })
  ).toEqual({
    location: null,
    pairedServer: 'env_remote'
  })
  db.close()
})
