import { expect, it } from 'vitest'
import { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import { testOrcaSessionId } from '#shared/agent-session/identity/orca-session-address-test-fixture'
import { dispatchReportMailbox } from '../runtime/orchestration/workers/reports/dispatch-report-mailbox'
import { commitBotLaneReplacement } from './bot-lane-replacement'
import { laneFixture } from './bot-lane.test-fixture'
import { ProfileStateWriterError } from '../persistence/profile-state/writer/profile-state-writer-errors'

const OLD = testOrcaSessionId('00000000-0000-4000-8000-000000000001')
const NEXT = testOrcaSessionId('00000000-0000-4000-8000-000000000002')

it('preserves both sessions and handed-over runs when the profile commit outcome is unknown', async () => {
  const db = new OrchestrationDb(':memory:')
  try {
    const run = db.runs.createRun({
      objective: 'work',
      coordinatorHandle: null,
      coordinatorPaneKey: null,
      coordinatorOrcaSessionId: OLD
    })
    const closed: string[] = []
    await expect(
      commitBotLaneReplacement(laneFixture({ currentChatId: OLD }), NEXT, OLD, true, {
        db,
        validate: () => {},
        save: async () => {
          throw new ProfileStateWriterError('unknown', 'commit unknown', 'indeterminate')
        },
        close: async (id) => {
          closed.push(id)
          return { stopped: true }
        },
        carry: async () => {
          throw new Error('must not carry')
        }
      })
    ).rejects.toThrow('commit unknown')
    expect(closed).toEqual([])
    expect(db.runs.getRun(run.id)?.coordinator_orca_session_id).toBe(NEXT)
  } finally {
    db.close()
  }
})

it('hands coordinator runs over before profile commit and close, preserving nested worker mailboxes', async () => {
  const db = new OrchestrationDb(':memory:')
  try {
    const run = db.runs.createRun({
      objective: 'lane work',
      coordinatorHandle: null,
      coordinatorPaneKey: null,
      coordinatorOrcaSessionId: OLD
    })
    const parentTask = db.tasks.createTask({ runId: run.id, spec: 'parent' })
    const parent = db.dispatches.createDispatchContext({
      taskId: parentTask.id,
      assigneeHandle: 'parent',
      creator: { kind: 'system' },
      maxDepth: 8
    })
    const task = db.tasks.createTask({ runId: run.id, spec: 'child' })
    const child = db.dispatches.createDispatchContext({
      taskId: task.id,
      assigneeHandle: 'child',
      creator: { kind: 'system' },
      maxDepth: 8
    })
    db.db
      .prepare('UPDATE dispatch_contexts SET creator_dispatch_id = ? WHERE id = ?')
      .run(parent.id, child.id)
    const before = db.dispatches.getDispatchContextById(child.id)!
    const mailbox = dispatchReportMailbox(db, before)
    expect(mailbox).toBe(`dispatch:${parent.id}`)
    const message = db.messages.insertMessage({
      from: 'child',
      to: mailbox,
      type: 'worker_done',
      subject: 'result'
    })
    let committed = false
    const closed: string[] = []
    const next = await commitBotLaneReplacement(
      laneFixture({ currentChatId: OLD }),
      NEXT,
      OLD,
      true,
      {
        db,
        validate: () => {},
        save: async () => {
          expect(db.runs.getRun(run.id)?.coordinator_orca_session_id).toBe(NEXT)
          expect(closed).toEqual([])
          committed = true
        },
        close: async (id) => {
          expect(committed).toBe(true)
          closed.push(id)
          return { stopped: true }
        },
        carry: async () => {
          expect(closed).toEqual([OLD])
        }
      }
    )
    expect(next.currentChatId).toBe(NEXT)
    expect(db.runs.getRun(run.id)?.coordinator_orca_session_id).toBe(NEXT)
    expect(db.dispatches.getDispatchContextById(child.id)).toEqual(before)
    expect(db.inbox.getMessageById(message.id)?.to_handle).toBe(mailbox)
  } finally {
    db.close()
  }
})

it('reverses handover and closes only the orphan after profile conflict', async () => {
  const db = new OrchestrationDb(':memory:')
  try {
    const run = db.runs.createRun({
      objective: 'work',
      coordinatorHandle: null,
      coordinatorPaneKey: null,
      coordinatorOrcaSessionId: OLD
    })
    const closed: string[] = []
    await expect(
      commitBotLaneReplacement(laneFixture({ currentChatId: OLD }), NEXT, OLD, true, {
        db,
        validate: () => {},
        save: async () => {
          throw new Error('lane_version_conflict')
        },
        close: async (id) => {
          closed.push(id)
          return { stopped: true }
        },
        carry: async () => {
          throw new Error('must not carry after failed commit')
        }
      })
    ).rejects.toThrow('lane_version_conflict')
    expect(closed).toEqual([NEXT])
    expect(db.runs.getRun(run.id)?.coordinator_orca_session_id).toBe(OLD)
  } finally {
    db.close()
  }
})

it('retires runs without handover after committing the replacement', async () => {
  const db = new OrchestrationDb(':memory:')
  try {
    const run = db.runs.createRun({
      objective: 'work',
      coordinatorHandle: null,
      coordinatorPaneKey: null,
      coordinatorOrcaSessionId: OLD
    })
    await commitBotLaneReplacement(laneFixture({ currentChatId: OLD }), NEXT, OLD, false, {
      db,
      validate: () => {},
      save: async () => {
        expect(db.runs.getRun(run.id)?.coordinator_orca_session_id).toBe(OLD)
      },
      close: async () => ({ stopped: true }),
      carry: async () => {}
    })
    expect(db.runs.getRun(run.id)?.coordinator_orca_session_id).toBeNull()
  } finally {
    db.close()
  }
})
