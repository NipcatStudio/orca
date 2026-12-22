// @orca-isolated-worker -- Suite hooks own the temporary SQL worker bundle.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { agentSessionConversationView } from '#shared/agent-session/lifecycle/leases/agent-session-conversation-view'
import type { AgentJournalRenderItem } from '#shared/agent-session/journal/agent-session-journal-types'
import type { OrcaSessionId } from '#shared/agent-session/identity/orca-session-address'
import { testOrcaSessionId } from '#shared/agent-session/identity/orca-session-address-test-fixture'
import type { Automation } from '#shared/automations/automation-definition'
import { makeTestBot } from '#shared/bots/core/bot.test-fixture'
import { BOT_WORK_CHOICE_DEFAULTS } from '#shared/bots/settings/bot-work-choices'
import type { BotLane, BotLaneStore } from '#shared/bots/bot-lanes'
import { folderWorkspaceKey } from '#shared/workspace/identity/workspace-scope'
import { closeReplacedBotChat } from '../bots/chats/bot-chat-replacement'
import type { startBotSession } from '../bots/chats/bot-chat-session'
import { closeGuardedBotLaneCandidate } from '../bots/bot-lane-candidate-cleanup'
import { BotItemWriteRevisions } from '../bots/items/bot-item-write-revisions'
import { BotItemsStore } from '../bots/items/bot-items-store'
import { resetBotLane } from '../bots/bot-lanes'
import { journalDomainDatabasePath } from '../native-chat/agent-session-journal/database/journal-host-database'
import { migrateJournalDomainSchema } from '../native-chat/agent-session-journal/database/journal-domain-schema'
import { setStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { agentSessionRecordFixture } from '../native-chat/testing/agent-session-record-test-fixture'
import { replaceBotLane } from '../persistence/loading-store/bot-state/bot-lane-state'
import { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import '../runtime/orchestration/db/contract-constants'
import '../runtime/orchestration/db/dispatch-row-writer'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { closeStructuredAgentSessionChild } from '../runtime/agent-session/lifecycle/structured-agent-session-close'
import SyncDatabase from '../sqlite/sync-database'
import { maybeRollOverBotAutomationChatLane } from './bot-automation-lane-rollover'
import {
  createRolloverTestHost,
  installStandaloneJournalReaderForTests
} from './bot-automation-rollover-host.test-fixture'

const GEN1 = testOrcaSessionId('00000000-0000-4000-8000-000000000701')
const GEN2 = testOrcaSessionId('00000000-0000-4000-8000-000000000702')
const GEN3 = testOrcaSessionId('00000000-0000-4000-8000-000000000703')
const NOW = 1_780_000_000_000
const TAKEAWAY = 'Cold session takeaway: queue healthy, PR #128 merged.'

function openOverBudgetDb(filePath: string, sessionId: string, replyText?: string): SyncDatabase {
  const db = new SyncDatabase(filePath)
  db.pragma('journal_mode = WAL')
  migrateJournalDomainSchema(db)
  db.prepare(
    `INSERT INTO journal_chat_state(session_id, workspace_id, epoch, last_sequence, highest_fence)
     VALUES (?, 'ws-1', 'ep-1', 1000, 1)`
  ).run(sessionId)
  const turnItem: AgentJournalRenderItem = {
    itemId: 'turn-over',
    revision: 1,
    sequence: 5,
    observedAt: NOW - 10_000,
    body: {
      kind: 'turn',
      turnId: 't-over',
      state: 'completed',
      startedAt: NOW - 12_000,
      completedAt: NOW - 10_000,
      contextUsage: {
        window: { tokens: 200_000, capturedAt: NOW - 10_000 },
        used: {
          kind: 'estimate',
          usage: {
            inputTokens: 135_000,
            cacheCreationInputTokens: 0,
            cacheReadInputTokens: 0,
            outputTokens: 200
          },
          capturedAt: NOW - 10_000
        }
      }
    }
  }
  db.prepare(
    `INSERT INTO journal_items(
       session_id, epoch, item_id, ordinal, revision, sequence, sequence_index, owner_fence,
       hidden, root, turn_marker, wire_bytes, kind, message_role, turn_id,
       context_clear, lifecycle_state, context_window, command_entry, assistant_prose, payload_json
     ) VALUES (?, 'ep-1', 'turn-over', 1, 1, 5, 0, 1, 0, 1, 1, null, 'turn', null, 't-over', 0, 'completed', 1, 0, 0, ?)`
  ).run(sessionId, JSON.stringify(turnItem))
  if (replyText) {
    const reply: AgentJournalRenderItem = {
      itemId: 'assistant-takeaway',
      revision: 1,
      sequence: 6,
      observedAt: NOW - 9_000,
      body: {
        kind: 'message',
        role: 'assistant',
        blocks: [{ type: 'text', text: replyText }]
      }
    }
    db.prepare(
      `INSERT INTO journal_items(
         session_id, epoch, item_id, ordinal, revision, sequence, sequence_index, owner_fence,
         hidden, root, turn_marker, wire_bytes, kind, message_role, turn_id,
         context_clear, lifecycle_state, context_window, command_entry, assistant_prose, payload_json
       ) VALUES (?, 'ep-1', ?, 2, 1, 6, 0, 1, 0, 1, 0, null, 'message', 'assistant', null, 0, null, 0, 0, 1, ?)`
    ).run(sessionId, reply.itemId, JSON.stringify(reply))
  }
  return db
}

function insertUserRow(
  db: SyncDatabase,
  sessionId: string,
  ordinal: number,
  observedAt: number
): void {
  const item: AgentJournalRenderItem = {
    itemId: `u-${ordinal}`,
    revision: 1,
    sequence: 10 + ordinal,
    observedAt,
    body: {
      kind: 'message',
      role: 'user',
      blocks: [{ type: 'text', text: `manual-${ordinal}` }]
    }
  }
  db.prepare(
    `INSERT INTO journal_items(
       session_id, epoch, item_id, ordinal, revision, sequence, sequence_index, owner_fence,
       hidden, root, turn_marker, wire_bytes, kind, message_role, turn_id,
       context_clear, lifecycle_state, context_window, command_entry, assistant_prose, payload_json
     ) VALUES (?, 'ep-1', ?, ?, 1, ?, 0, 1, 0, 1, 0, null, 'message', 'user', null, 0, null, 0, 0, 0, ?)`
  ).run(sessionId, item.itemId, ordinal, 10 + ordinal, JSON.stringify(item))
}

function insertPendingApproval(db: SyncDatabase, sessionId: string): void {
  db.prepare(
    `INSERT INTO journal_items(
       session_id, epoch, item_id, ordinal, revision, sequence, sequence_index, owner_fence,
       hidden, root, turn_marker, wire_bytes, kind, message_role, turn_id,
       context_clear, lifecycle_state, context_window, command_entry, assistant_prose, payload_json
     ) VALUES (?, 'ep-1', 'approval-pending', 3, 1, 7, 0, 1, 0, 1, 0, null, 'approval', null, null, 0, 'pending', 0, 0, 0, ?)`
  ).run(sessionId, '{"itemId":"approval-pending","revision":1,"sequence":7}')
}

function makePatrolAutomation(overrides: Partial<Automation> = {}): Automation {
  return {
    id: 'auto-patrol',
    name: 'Patrol',
    prompt: 'Check status.',
    precheck: null,
    agentId: 'antigravity',
    projectId: '',
    executionTargetType: 'local',
    executionTargetId: 'local',
    schedulerOwner: 'local_host_service',
    workspaceMode: 'existing',
    workspaceId: 'folder:ws-1',
    baseBranch: null,
    reuseSession: true,
    timezone: 'UTC',
    rrule: 'FREQ=HOURLY;INTERVAL=2',
    dtstart: NOW - 86_400_000,
    enabled: true,
    nextRunAt: NOW + 3_600_000,
    missedRunPolicy: 'run_once_within_grace',
    missedRunGraceMinutes: 120,
    createdAt: NOW - 86_400_000,
    updatedAt: NOW - 86_400_000,
    bot: {
      botId: 'bot-1',
      runsIn: 'chat',
      resultsTo: 'chat',
      chat: { sessionId: GEN1, title: 'Patrol' }
    },
    ...overrides
  }
}

function addUnreadDirectMail(orchDb: OrchestrationDb, sessionId: string, id: string): void {
  orchDb.messages.insertMessage({
    id,
    from: 'run:peer',
    to: `orca_session_id:${sessionId}`,
    subject: 'Unread direct mail',
    body: 'Still unread'
  })
}

function addActiveWork(orchDb: OrchestrationDb, sessionId: OrcaSessionId): void {
  const run = orchDb.runs.createRun({
    objective: 'Unsettled cold patrol work',
    coordinatorHandle: null,
    coordinatorPaneKey: null,
    coordinatorOrcaSessionId: sessionId
  })
  orchDb.tasks.createTask({ runId: run.id, spec: 'Unsettled task' })
}

describe('cold session rollover safety', () => {
  let root = ''
  let resetReaderPath: (() => void) | null = null
  const hostDisposers: (() => Promise<void>)[] = []
  const extraDisposers: (() => void)[] = []

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orca-rollover-cold-'))
    resetReaderPath = installStandaloneJournalReaderForTests()
  })

  afterEach(async () => {
    while (hostDisposers.length > 0) {
      await hostDisposers.pop()!()
    }
    while (extraDisposers.length > 0) {
      extraDisposers.pop()!()
    }
    setStructuredAgentSessionHost(null)
    resetReaderPath?.()
    resetReaderPath = null
    rmSync(root, { recursive: true, force: true })
  })

  async function mountColdFixture(
    stateDir: string,
    options?: {
      cold?: ReadonlySet<string>
      currentWorkBusy?: (sessionId: string) => boolean
      background?: ReadonlySet<string>
    }
  ) {
    const bot = makeTestBot({ id: 'bot-1', agent: 'antigravity', folderWorkspaceId: 'ws-1' })
    const localItems = BotItemsStore.open(':memory:')
    const localOrch = new OrchestrationDb(':memory:')
    extraDisposers.push(() => {
      localItems.dispose()
      localOrch.close()
    })
    const records = new Map(
      [GEN1, GEN2, GEN3].map((id) => {
        const record = agentSessionRecordFixture({
          sessionId: id,
          provider: id === GEN1 ? 'codex' : 'antigravity',
          location: { workspaceId: folderWorkspaceKey('ws-1') }
        })
        return [id, { record, view: agentSessionConversationView(record) }] as const
      })
    )
    let laneState: BotLaneStore = {
      lanes: [
        {
          id: 'lane-patrol',
          botId: bot.id,
          homeOf: 'owner',
          slug: 'patrol',
          name: 'Patrol',
          purpose: 'Periodic patrol',
          charterRevision: 1,
          currentChatId: GEN1,
          state: 'active',
          sortOrder: 1,
          version: 1,
          createdAt: 1,
          updatedAt: 1
        }
      ],
      memberships: [
        { laneId: 'lane-patrol', chatId: GEN1, generation: 1, status: 'current', startedAt: 1 }
      ]
    }
    const closedSessions: string[] = []
    const nextMinted = [GEN2, GEN3]
    const background = options?.background ?? new Set([GEN1, GEN2, GEN3])
    const testHost = await createRolloverTestHost({
      stateDir,
      records,
      visibleSessionIds: () => [GEN1, GEN2, GEN3],
      backgroundSessionIds: background,
      coldCurrentWork: (id) => options?.cold?.has(id) === true,
      currentWorkBusy: options?.currentWorkBusy,
      useRealClose: true,
      onCloseRecorded: (sessionId) => {
        if (!closedSessions.includes(sessionId)) {
          closedSessions.push(sessionId)
        }
      }
    })
    hostDisposers.push(testHost.dispose)

    const startSession: typeof startBotSession = async () => nextMinted.shift() ?? GEN3
    const resetWithRealClose: typeof resetBotLane = (rt, targetBot, homeOf, slug, opts) =>
      resetBotLane(rt, targetBot, homeOf, slug, {
        ...opts,
        startSession
      })

    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: controlled runtime seam wiring real stores and resetBotLane.
    const runtime = {
      bots: {
        assertEnabled: () => undefined,
        enabled: () => true,
        list: () => [bot],
        workChoices: () => BOT_WORK_CHOICE_DEFAULTS
      },
      lookAround: { botOfLook: () => null, botOfTidyUp: () => null },
      listAutomationRuns: () => [],
      ensureStructuredAgentSessionHost: async () => undefined,
      getOrchestrationDb: () => localOrch,
      getExistingOrchestrationDb: () => localOrch,
      requireStore: () => ({
        getBotLanes: () => laneState,
        getSettings: () => ({}),
        saveBotLane: async (lane: BotLane, expectedVersion: number | null) => {
          const current = laneState.lanes.find((entry) => entry.id === lane.id)
          if (expectedVersion !== null && current && current.version !== expectedVersion) {
            throw new Error('lane_version_conflict')
          }
          laneState = replaceBotLane(laneState, lane)
        }
      }),
      botItems: {
        itemWrites: new BotItemWriteRevisions(),
        openedStore: () => localItems,
        store: () => localItems,
        chatRootOf: (id: string) => id
      },
      parts: {
        chats: {
          chatTabPersonOf: () => 'owner',
          chatTabPeople: () => ['owner'],
          captureStructuredAgentSessionPresentation: () => ({ raw: null, saved: [] }),
          currentLocalStructuredSessionPresentation: () => null,
          retireStructuredAgentSessionTabFromSnapshot: () => undefined,
          removeCapturedStructuredSessionSavedTabs: () => undefined
        },
        tabClose: {
          closeChatTabs: async () => ({ hostList: true })
        }
      },
      chatTabPersonOf: () => 'owner',
      chatTabPeople: () => ['owner'],
      closeChatTabs: async () => ({ hostList: true }),
      captureStructuredAgentSessionPresentation: () => ({ raw: null, saved: [] }),
      currentLocalStructuredSessionPresentation: () => null,
      retireStructuredAgentSessionTabFromSnapshot: () => undefined,
      removeCapturedStructuredSessionSavedTabs: () => undefined,
      notifyBotsChanged: () => undefined
    } as unknown as OrcaRuntimeService

    return {
      bot,
      runtime,
      testHost,
      orchDb: localOrch,
      resetWithRealClose,
      getLaneState: () => laneState,
      closedSessions
    }
  }

  it('[cold-currentWork] rolls over a cold session, carries its takeaway, and closes the old generation through the real host', async () => {
    const stateDir = join(root, 'cold-rollover')
    mkdirSync(stateDir, { recursive: true })
    openOverBudgetDb(journalDomainDatabasePath(stateDir), GEN1, TAKEAWAY).close()
    const fixture = await mountColdFixture(stateDir, { cold: new Set([GEN1]) })

    const rolled = await maybeRollOverBotAutomationChatLane(
      fixture.runtime,
      fixture.bot,
      makePatrolAutomation(),
      { trigger: 'scheduled' },
      { chosenChat: GEN1, home: 'owner' },
      { now: NOW, stateDirectory: stateDir, resetLane: fixture.resetWithRealClose }
    )

    expect(rolled).toEqual({ chatId: GEN2, carryoverSummary: TAKEAWAY })
    expect(fixture.getLaneState().lanes[0]?.currentChatId).toBe(GEN2)
    expect(fixture.getLaneState().memberships.find((entry) => entry.chatId === GEN1)?.status).toBe(
      'retired'
    )
    expect(fixture.closedSessions).toEqual([GEN1])
    expect(fixture.testHost.guardedCloseCalls).toEqual([GEN1])
    expect(fixture.testHost.unconditionalCloseCalls).toEqual([])
  })

  it('[cold-close] real host.close admits an unattached session as idle and reports it stopped', async () => {
    const stateDir = join(root, 'cold-close')
    mkdirSync(stateDir, { recursive: true })
    openOverBudgetDb(journalDomainDatabasePath(stateDir), GEN1).close()
    const fixture = await mountColdFixture(stateDir, { cold: new Set([GEN1]) })
    const seen: { sessionId: string | null; state: string }[] = []

    const outcome = await closeStructuredAgentSessionChild(GEN1, {
      evictedBy: 'bot-chat-replaced',
      runtime: fixture.runtime,
      skipBotHandover: true,
      admitClose: (work) => {
        seen.push(work)
        return work.state === 'idle'
      }
    })

    expect(outcome).toMatchObject({ stopped: true, closeAttempted: true })
    expect(seen).toEqual([{ sessionId: GEN1, state: 'idle' }])
    expect(fixture.testHost.host.hasSession(GEN1)).toBe(false)
  })

  it('[cold-candidate] guarded candidate cleanup closes a cold candidate session', async () => {
    const stateDir = join(root, 'cold-candidate')
    mkdirSync(stateDir, { recursive: true })
    openOverBudgetDb(journalDomainDatabasePath(stateDir), GEN2).close()
    const fixture = await mountColdFixture(stateDir, { cold: new Set([GEN2]) })

    const closed = await closeGuardedBotLaneCandidate(
      fixture.runtime,
      fixture.bot,
      GEN2,
      closeReplacedBotChat,
      { stateDirectory: stateDir }
    )

    expect(closed).toMatchObject({ stopped: true })
    expect(fixture.closedSessions).toEqual([GEN2])
    expect(fixture.testHost.guardedCloseCalls).toEqual([GEN2])
  })

  it('[cold-guards] still blocks a live working turn, direct debt, active work, 24h manual messages, and pending approvals', async () => {
    const runBlockedCase = async (
      name: string,
      options: {
        cold?: boolean
        currentWorkBusy?: boolean
        seedDb?: (db: SyncDatabase) => void
        seedRuntime?: (ctx: Awaited<ReturnType<typeof mountColdFixture>>) => void
      }
    ) => {
      const stateDir = join(root, name)
      mkdirSync(stateDir, { recursive: true })
      const db = openOverBudgetDb(journalDomainDatabasePath(stateDir), GEN1)
      options.seedDb?.(db)
      db.close()
      const fixture = await mountColdFixture(stateDir, {
        cold: options.cold === false ? undefined : new Set([GEN1]),
        currentWorkBusy: options.currentWorkBusy ? (id) => id === GEN1 : undefined
      })
      options.seedRuntime?.(fixture)

      const rolled = await maybeRollOverBotAutomationChatLane(
        fixture.runtime,
        fixture.bot,
        makePatrolAutomation(),
        { trigger: 'scheduled' },
        { chosenChat: GEN1, home: 'owner' },
        { now: NOW, stateDirectory: stateDir, resetLane: fixture.resetWithRealClose }
      )

      expect(rolled).toBeNull()
      expect(fixture.getLaneState().lanes[0]?.currentChatId).toBe(GEN1)
      expect(fixture.closedSessions).toEqual([])
    }

    await runBlockedCase('working-turn', { cold: false, currentWorkBusy: true })
    await runBlockedCase('direct-debt', {
      seedRuntime: (fixture) => addUnreadDirectMail(fixture.orchDb, GEN1, 'msg-cold-unread')
    })
    await runBlockedCase('active-work', {
      seedRuntime: (fixture) => addActiveWork(fixture.orchDb, GEN1)
    })
    await runBlockedCase('manual-owner', {
      seedDb: (db) => insertUserRow(db, GEN1, 10, NOW - 2 * 3_600_000)
    })
    await runBlockedCase('pending-approval', {
      seedDb: (db) => insertPendingApproval(db, GEN1)
    })
  })
})
