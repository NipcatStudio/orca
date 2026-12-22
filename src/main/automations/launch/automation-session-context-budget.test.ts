// @orca-isolated-worker -- Suite hooks own the temporary SQL worker bundle.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { agentSessionConversationView } from '#shared/agent-session/lifecycle/leases/agent-session-conversation-view'
import { testOrcaSessionId } from '#shared/agent-session/identity/orca-session-address-test-fixture'
import type { AgentJournalRenderItem } from '#shared/agent-session/journal/agent-session-journal-types'
import { EVENT_ONLY_SCHEDULE } from '#shared/automation-event-triggers'
import type { Automation } from '#shared/automations/automation-definition'
import type { AutomationRun } from '#shared/automations/history/automation-run'
import { makeTestBot } from '#shared/bots/core/bot.test-fixture'
import type { BotLane, BotLaneStore } from '#shared/bots/bot-lanes'
import { folderWorkspaceKey } from '#shared/workspace/identity/workspace-scope'
import { BotItemWriteRevisions } from '../../bots/items/bot-item-write-revisions'
import { BotItemsStore } from '../../bots/items/bot-items-store'
import { journalDomainDatabasePath } from '../../native-chat/agent-session-journal/database/journal-host-database'
import { readSessionContextBudgetFromDb } from '../../native-chat/agent-session-journal/journal-domain-automation-rollover'
import { migrateJournalDomainSchema } from '../../native-chat/agent-session-journal/database/journal-domain-schema'
import { setStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { agentSessionRecordFixture } from '../../native-chat/testing/agent-session-record-test-fixture'
import { OrchestrationDb } from '../../runtime/orchestration/db/orchestration-db'
import '../../runtime/orchestration/db/contract-constants'
import '../../runtime/orchestration/db/dispatch-row-writer'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import SyncDatabase from '../../sqlite/sync-database'
import { createBotAutomationDispatcher } from '../bot-automation-launch'
import {
  MANUAL_OWNER_MESSAGE_PROTECT_WINDOW_MS,
  maybeRollOverBotAutomationChatLane,
  resolveActiveBotLaneChatId
} from '../bot-automation-lane-rollover'
import {
  createRolloverTestHost,
  installStandaloneJournalReaderForTests
} from '../bot-automation-rollover-host.test-fixture'
import { formatAutomationCarryoverPrompt } from './automation-chat-agent-launch'
import { reuseAutomationChat } from './automation-chat-session-reuse'
import {
  AUTOMATION_CONTEXT_FALLBACK_MAX_PAYLOAD_BYTES,
  AUTOMATION_CONTEXT_FALLBACK_MAX_TURNS,
  effectiveAutomationReuseContextThreshold,
  readAutomationSessionContextBudget,
  shouldRollOverAutomationSessionContext
} from './automation-session-context-budget'

const PATROL_GEN1 = testOrcaSessionId('00000000-0000-4000-8000-000000000301')
const PATROL_GEN2 = testOrcaSessionId('00000000-0000-4000-8000-000000000302')
const REUSE_CHAT = testOrcaSessionId('00000000-0000-4000-8000-000000000303')
const NOW = 1_780_000_000_000

function openDomainDb(filePath: string, sessionId: string, epoch = 'ep-1'): SyncDatabase {
  const db = new SyncDatabase(filePath)
  db.pragma('journal_mode = WAL')
  migrateJournalDomainSchema(db)
  db.prepare(
    `INSERT INTO journal_chat_state(session_id, workspace_id, epoch, last_sequence, highest_fence)
     VALUES (?, 'ws-1', ?, 1000, 1)`
  ).run(sessionId, epoch)
  return db
}

function insertJournalRow(
  db: SyncDatabase,
  sessionId: string,
  item: AgentJournalRenderItem,
  cols: {
    ordinal: number
    turnMarker?: number
    contextWindow?: number
    contextClear?: number
    wireBytes?: number
    lifecycleState?: string | null
    turnId?: string | null
  }
): void {
  const role = item.body.kind === 'message' ? item.body.role : null
  db.prepare(
    `INSERT INTO journal_items(
       session_id, epoch, item_id, ordinal, revision, sequence, sequence_index, owner_fence,
       hidden, root, turn_marker, wire_bytes, kind, message_role, turn_id,
       context_clear, lifecycle_state, context_window, command_entry, assistant_prose, payload_json
     ) VALUES (?, 'ep-1', ?, ?, ?, ?, 0, 1, 0, 1, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
  ).run(
    sessionId,
    item.itemId,
    cols.ordinal,
    item.revision,
    item.sequence,
    cols.turnMarker ?? 0,
    cols.wireBytes ?? null,
    item.body.kind,
    role,
    cols.turnId ?? null,
    cols.contextClear ?? 0,
    cols.lifecycleState ?? null,
    cols.contextWindow ?? 0,
    role === 'assistant' ? 1 : 0,
    JSON.stringify(item)
  )
}

function seedMsg(
  db: SyncDatabase,
  sessionId: string,
  spec: {
    id: string
    seq: number
    ord: number
    at: number
    role: 'user' | 'assistant'
    text: string
    origin?: 'automation-run' | 'connector'
    wireBytes?: number
  }
): void {
  insertJournalRow(
    db,
    sessionId,
    {
      itemId: spec.id,
      revision: 1,
      sequence: spec.seq,
      observedAt: spec.at,
      body: {
        kind: 'message',
        role: spec.role,
        ...(spec.origin ? { origin: spec.origin } : {}),
        blocks: [{ type: 'text', text: spec.text }]
      }
    },
    { ordinal: spec.ord, wireBytes: spec.wireBytes }
  )
}

function seedTurn(
  db: SyncDatabase,
  sessionId: string,
  spec: {
    id: string
    seq: number
    ord: number
    at: number
    inputTokens?: number
    cacheReadInputTokens?: number
    windowTokens?: number
  }
): void {
  const hasUsage = spec.inputTokens !== undefined
  const contextUsage = hasUsage
    ? {
        ...(spec.windowTokens
          ? { window: { tokens: spec.windowTokens, capturedAt: spec.at } }
          : {}),
        used: {
          kind: 'estimate' as const,
          usage: {
            inputTokens: spec.inputTokens!,
            cacheCreationInputTokens: 0,
            cacheReadInputTokens: spec.cacheReadInputTokens ?? 0,
            outputTokens: 300
          },
          capturedAt: spec.at
        }
      }
    : undefined
  insertJournalRow(
    db,
    sessionId,
    {
      itemId: `item-${spec.id}`,
      revision: 1,
      sequence: spec.seq,
      observedAt: spec.at,
      body: {
        kind: 'turn',
        turnId: spec.id,
        state: 'completed',
        startedAt: spec.at - 1_000,
        completedAt: spec.at,
        ...(contextUsage ? { contextUsage } : {})
      }
    },
    {
      ordinal: spec.ord,
      turnMarker: 1,
      contextWindow: spec.windowTokens ? 1 : 0,
      lifecycleState: 'completed',
      turnId: spec.id
    }
  )
}

function makeRun(overrides: Partial<AutomationRun> = {}): AutomationRun {
  return {
    id: 'run-1',
    automationId: 'auto-patrol',
    title: 'Patrol',
    trigger: 'scheduled',
    status: 'completed',
    scheduledFor: NOW,
    createdAt: NOW,
    startedAt: NOW,
    dispatchedAt: NOW,
    sessionKind: 'chat',
    chatSessionId: null,
    workspaceId: 'repo-1::/work/app',
    terminalSessionId: null,
    terminalPaneKey: null,
    terminalPtyId: null,
    outputSnapshot: null,
    precheckResult: null,
    usage: null,
    error: null,
    ...overrides
  }
}

function makePeriodicAutomation(overrides: Partial<Automation> = {}): Automation {
  return {
    id: 'auto-patrol',
    name: 'Patrol',
    prompt: 'Inspect active work items and summarize blockers.',
    precheck: null,
    agentId: 'antigravity',
    projectId: '',
    executionTargetType: 'local',
    executionTargetId: 'local',
    schedulerOwner: 'local_host_service',
    workspaceMode: 'existing',
    workspaceId: 'repo-1::/work/app',
    baseBranch: null,
    reuseSession: true,
    timezone: 'UTC',
    rrule: 'FREQ=HOURLY;INTERVAL=4',
    dtstart: NOW - 86_400_000,
    enabled: true,
    nextRunAt: NOW + 3_600_000,
    missedRunPolicy: 'run_once_within_grace',
    missedRunGraceMinutes: 120,
    createdAt: NOW - 86_400_000,
    updatedAt: NOW - 86_400_000,
    ...overrides
  }
}

describe('Wave 3 automation 120K context budget rollover, fallbacks, and Bot Lane safety guards', () => {
  let root = ''
  let orchDb: OrchestrationDb | null = null
  let itemStore: BotItemsStore | null = null
  let resetReaderPath: (() => void) | null = null
  let disposeHost: (() => Promise<void>) | null = null

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orca-auto-budget-w3-'))
    resetReaderPath = installStandaloneJournalReaderForTests()
  })

  afterEach(async () => {
    await disposeHost?.()
    disposeHost = null
    setStructuredAgentSessionHost(null)
    resetReaderPath?.()
    resetReaderPath = null
    itemStore?.dispose()
    itemStore = null
    orchDb?.close()
    orchDb = null
    rmSync(root, { recursive: true, force: true })
  })

  it('defaults periodic scheduled runs to 120K, honors 0 disablement, and never auto-rotates --once or event runs', () => {
    const periodic = makePeriodicAutomation()
    expect(effectiveAutomationReuseContextThreshold(periodic, 'scheduled')).toBe(120_000)
    expect(effectiveAutomationReuseContextThreshold(periodic, 'manual')).toBe(120_000)
    expect(effectiveAutomationReuseContextThreshold(periodic, 'event')).toBe(0)
    expect(
      effectiveAutomationReuseContextThreshold(
        makePeriodicAutomation({ maxReuseContextTokens: 0 }),
        'scheduled'
      )
    ).toBe(0)
    expect(
      effectiveAutomationReuseContextThreshold(
        makePeriodicAutomation({ maxReuseContextTokens: 80_000 }),
        'scheduled'
      )
    ).toBe(80_000)
    expect(
      effectiveAutomationReuseContextThreshold(
        makePeriodicAutomation({ once: { by: NOW + 60_000 } }),
        'scheduled'
      )
    ).toBe(0)
    expect(
      effectiveAutomationReuseContextThreshold(
        makePeriodicAutomation({ ...EVENT_ONLY_SCHEDULE }),
        'scheduled'
      )
    ).toBe(0)
  })

  it('reads contextUsage via journal_items_context_window, truncates tail takeaway to <= 600 chars, and applies turn/byte fallbacks', () => {
    const db = openDomainDb(':memory:', PATROL_GEN1)
    try {
      const longIntro = 'Step check passed without anomalies.\n'.repeat(25)
      const tailConclusion = 'Final patrol conclusion: 0 stuck workers, 2 items awaiting review.'
      seedMsg(db, PATROL_GEN1, {
        id: 'msg-a1',
        seq: 10,
        ord: 0,
        at: NOW - 10_000,
        role: 'assistant',
        text: `${longIntro}${tailConclusion}`
      })
      seedMsg(db, PATROL_GEN1, {
        id: 'msg-a2',
        seq: 11,
        ord: 1,
        at: NOW - 5_000,
        role: 'assistant',
        text: 'NO_REPLY'
      })
      seedTurn(db, PATROL_GEN1, {
        id: 't1',
        seq: 12,
        ord: 2,
        at: NOW - 4_000,
        inputTokens: 22_500,
        cacheReadInputTokens: 105_000,
        windowTokens: 200_000
      })

      const budget = readSessionContextBudgetFromDb(db, PATROL_GEN1)
      expect(budget.usedTokens).toBe(127_500)
      expect(shouldRollOverAutomationSessionContext(budget, 120_000)).toBe(true)
      expect(shouldRollOverAutomationSessionContext(budget, 0)).toBe(false)
      expect(budget.carryoverSummary!.length).toBeLessThanOrEqual(600)
      expect(budget.carryoverSummary).toContain(tailConclusion)
    } finally {
      db.close()
    }

    const fallbackDb = openDomainDb(':memory:', REUSE_CHAT)
    try {
      for (let i = 1; i <= AUTOMATION_CONTEXT_FALLBACK_MAX_TURNS; i++) {
        seedTurn(fallbackDb, REUSE_CHAT, { id: `turn-${i}`, seq: i, ord: i, at: NOW - 1_000 })
      }
      const byTurns = readSessionContextBudgetFromDb(fallbackDb, REUSE_CHAT)
      expect(byTurns.usedTokens).toBeNull()
      expect(byTurns.turnCount).toBe(AUTOMATION_CONTEXT_FALLBACK_MAX_TURNS)
      expect(shouldRollOverAutomationSessionContext(byTurns, 120_000)).toBe(true)

      insertJournalRow(
        fallbackDb,
        REUSE_CHAT,
        {
          itemId: 'clear-1',
          revision: 1,
          sequence: 100,
          observedAt: NOW - 500,
          body: {
            kind: 'status',
            text: 'Cleared',
            contextClear: { operationId: 'clear-op-1', afterFence: 1, clearedAt: NOW - 500 }
          }
        },
        { ordinal: 100, contextClear: 1 }
      )
      const afterClear = readSessionContextBudgetFromDb(fallbackDb, REUSE_CHAT)
      expect(afterClear.turnCount).toBe(0)
      expect(shouldRollOverAutomationSessionContext(afterClear, 120_000)).toBe(false)

      seedMsg(fallbackDb, REUSE_CHAT, {
        id: 'heavy-msg',
        seq: 101,
        ord: 101,
        at: NOW - 100,
        role: 'assistant',
        text: 'Summary ok.',
        wireBytes: AUTOMATION_CONTEXT_FALLBACK_MAX_PAYLOAD_BYTES
      })
      const byBytes = readSessionContextBudgetFromDb(fallbackDb, REUSE_CHAT)
      expect(byBytes.totalPayloadBytes).toBeGreaterThanOrEqual(
        AUTOMATION_CONTEXT_FALLBACK_MAX_PAYLOAD_BYTES
      )
      expect(shouldRollOverAutomationSessionContext(byBytes, 120_000)).toBe(true)
    } finally {
      fallbackDb.close()
    }
  })

  it('Track A: reuseAutomationChat falls back to fresh-launch with [Previous run takeaway] when >= 120K and keeps reusing when maxReuseContextTokens is 0', async () => {
    const stateDir = join(root, 'track-a-state')
    mkdirSync(stateDir, { recursive: true })
    const db = openDomainDb(journalDomainDatabasePath(stateDir), REUSE_CHAT)
    seedMsg(db, REUSE_CHAT, {
      id: 'a-prev',
      seq: 1,
      ord: 0,
      at: NOW - 2_000,
      role: 'assistant',
      text: 'Nightly lint clean; 1 flaky test tracked in #42.'
    })
    seedTurn(db, REUSE_CHAT, { id: 'tp1', seq: 2, ord: 1, at: NOW - 1_000, inputTokens: 130_000 })
    db.close()

    const send = vi.fn()
    const reuseRec = agentSessionRecordFixture({
      sessionId: REUSE_CHAT,
      provider: 'antigravity',
      location: { workspaceId: 'repo-1::/work/app' }
    })
    const testHost = await createRolloverTestHost({
      stateDir,
      records: new Map([
        [REUSE_CHAT, { record: reuseRec, view: agentSessionConversationView(reuseRec) }]
      ]),
      visibleSessionIds: () => [REUSE_CHAT],
      onSend: (id) => send(id)
    })
    disposeHost = testHost.dispose

    const store = {
      readOnly: false,
      selectWritableRecord: () => ({ kind: 'writable' }),
      isSessionUnreadable: () => false,
      getConversation: () => ({
        provider: 'antigravity',
        location: { workspaceId: 'repo-1::/work/app' },
        currentFence: 1
      })
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: minimal runtime double for unit-testing reuseAutomationChat rollover.
    const runtime = {
      openAgentSessionRecordStore: async () => store,
      ensureStructuredAgentSessionHost: async () => undefined,
      publishStructuredAgentSessionTab: async () => undefined,
      chatTabPersonOf: () => 'no-one'
    } as unknown as OrcaRuntimeService

    const runs: AutomationRun[] = [
      makeRun({
        id: 'run-prev',
        scheduledFor: NOW - 14_400_000,
        createdAt: NOW - 14_400_000,
        chatSessionId: REUSE_CHAT
      })
    ]
    const gate = {
      check: () => {},
      accept: () => {},
      open: () => true,
      signal: new AbortController().signal
    }
    const repoTarget = {
      ok: true as const,
      cwd: root,
      repo: { id: 'repo-1', path: '/work/app', displayName: 'app', badgeColor: '#000', addedAt: 1 }
    }

    let capturedCarryover: string | null = null
    const overBudget = await reuseAutomationChat(
      runtime,
      {
        automation: makePeriodicAutomation(),
        run: { id: 'r1', title: 'Patrol', scheduledFor: NOW, createdAt: NOW, trigger: 'scheduled' },
        target: repoTarget,
        runs,
        gate
      },
      {
        onRollover: (summary) => {
          capturedCarryover = summary
        }
      }
    )
    expect(overBudget).toBeNull()
    expect(send).not.toHaveBeenCalled()
    expect(formatAutomationCarryoverPrompt('Run patrol checks.', capturedCarryover)).toBe(
      '[Previous run takeaway]: Nightly lint clean; 1 flaky test tracked in #42.\n\nRun patrol checks.'
    )

    const disabledRollover = await reuseAutomationChat(runtime, {
      automation: makePeriodicAutomation({ maxReuseContextTokens: 0 }),
      run: { id: 'r2', title: 'Patrol', scheduledFor: NOW, createdAt: NOW, trigger: 'scheduled' },
      target: repoTarget,
      runs,
      gate
    })
    expect(disabledRollover?.chatSessionId).toBe(REUSE_CHAT)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('Track B: defers Bot Lane rollover on pending Needs you, active workers, or <24h manual owner messages, and executes lossless resetBotLane when clear', async () => {
    const stateDir = join(root, 'track-b-state')
    mkdirSync(stateDir, { recursive: true })
    orchDb = new OrchestrationDb(':memory:')
    itemStore = BotItemsStore.open(':memory:')

    const bot = makeTestBot({
      id: 'bot-1',
      name: 'PatrolBot',
      agent: 'antigravity',
      folderWorkspaceId: 'bot-fw-1',
      chatSessionId: testOrcaSessionId('00000000-0000-4000-8000-000000000300')
    })

    const dbPath = journalDomainDatabasePath(stateDir)
    const jdb = openDomainDb(dbPath, PATROL_GEN1)
    seedMsg(jdb, PATROL_GEN1, {
      id: 'auto-user-1',
      seq: 1,
      ord: 0,
      at: NOW - 3_600_000,
      role: 'user',
      origin: 'automation-run',
      text: 'Inspect active work items.'
    })
    seedMsg(jdb, PATROL_GEN1, {
      id: 'auto-reply-1',
      seq: 2,
      ord: 1,
      at: NOW - 3_590_000,
      role: 'assistant',
      text: 'Patrol takeaway: queue healthy, PR #128 merged.'
    })
    seedTurn(jdb, PATROL_GEN1, {
      id: 'pt-1',
      seq: 3,
      ord: 2,
      at: NOW - 3_590_000,
      inputTokens: 25_000,
      cacheReadInputTokens: 120_000,
      windowTokens: 200_000
    })
    jdb.close()

    expect((await readAutomationSessionContextBudget(stateDir, PATROL_GEN1)).usedTokens).toBe(
      145_000
    )

    const records = new Map<
      string,
      {
        record: ReturnType<typeof agentSessionRecordFixture>
        view: ReturnType<typeof agentSessionConversationView>
      }
    >(
      [PATROL_GEN1, PATROL_GEN2].map((sessionId) => {
        const record = agentSessionRecordFixture({
          sessionId,
          provider: 'antigravity',
          location: { workspaceId: folderWorkspaceKey(bot.folderWorkspaceId) }
        })
        return [sessionId, { record, view: agentSessionConversationView(record) }]
      })
    )
    const laneState: BotLaneStore = {
      lanes: [
        {
          id: 'lane-patrol',
          botId: bot.id,
          homeOf: 'owner',
          slug: 'patrol',
          name: 'Patrol',
          purpose: '4h patrol',
          charterRevision: 1,
          currentChatId: PATROL_GEN1,
          state: 'active',
          sortOrder: 1,
          version: 1,
          createdAt: NOW - 86_400_000,
          updatedAt: NOW - 86_400_000
        }
      ],
      memberships: [
        {
          laneId: 'lane-patrol',
          chatId: PATROL_GEN1,
          generation: 1,
          status: 'current',
          startedAt: NOW - 86_400_000
        }
      ]
    }

    const testHost = await createRolloverTestHost({
      stateDir,
      records,
      visibleSessionIds: () => [...records.keys()]
    })
    disposeHost = testHost.dispose

    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: minimal runtime double for unit-testing lane rollover guards.
    const runtime = {
      bots: { list: () => [bot] },
      lookAround: { botOfLook: () => null, botOfTidyUp: () => null },
      ensureStructuredAgentSessionHost: async () => undefined,
      getOrchestrationDb: () => orchDb!,
      notifyBotsChanged: () => {},
      requireStore: () => ({
        getBotLanes: () => laneState,
        getSettings: () => ({}),
        saveBotLane: async (next: BotLane) => {
          laneState.lanes = laneState.lanes.map((l) => (l.id === next.id ? next : l))
          if (next.currentChatId && next.currentChatId !== PATROL_GEN1) {
            laneState.memberships = [
              {
                laneId: next.id,
                chatId: PATROL_GEN1,
                generation: 1,
                status: 'retired',
                startedAt: NOW - 86_400_000,
                retiredAt: NOW
              },
              {
                laneId: next.id,
                chatId: next.currentChatId,
                generation: 2,
                status: 'current',
                startedAt: NOW
              }
            ]
          }
        }
      }),
      botItems: {
        itemWrites: new BotItemWriteRevisions(),
        chatRootOf: (id: string) => id,
        openedStore: () => itemStore!,
        store: () => itemStore!
      }
    } as unknown as OrcaRuntimeService

    const patrolAuto = makePeriodicAutomation({
      bot: {
        botId: bot.id,
        runsIn: 'chat',
        chat: { sessionId: PATROL_GEN1, title: 'Patrol' },
        resultsTo: 'chat'
      }
    })
    const dest = { chosenChat: PATROL_GEN1, home: 'owner' as const }

    // 1. --once never rolls over.
    expect(
      await maybeRollOverBotAutomationChatLane(
        runtime,
        bot,
        { ...patrolAuto, once: { by: NOW + 60_000 } },
        { trigger: 'scheduled' },
        dest,
        { now: NOW, stateDirectory: stateDir }
      )
    ).toBeNull()

    // 2. Unresolved `Needs you` item defers rollover.
    const actor = { kind: 'bot' as const, botId: bot.id, chatId: PATROL_GEN1 }
    const needsYouItem = itemStore.add(
      {
        ownerBotId: bot.id,
        chatId: PATROL_GEN1,
        laneId: 'lane-patrol',
        source: { kind: 'chat', title: 'Patrol' },
        title: 'Approve rotation?',
        status: 'working',
        links: []
      },
      actor
    )
    itemStore.set(needsYouItem.uid, { status: 'needs_you', comment: 'Rotate keys?' }, actor)
    expect(
      await maybeRollOverBotAutomationChatLane(
        runtime,
        bot,
        patrolAuto,
        { trigger: 'scheduled' },
        dest,
        {
          now: NOW,
          stateDirectory: stateDir
        }
      )
    ).toBeNull()
    itemStore.ownerStatus({ uids: [needsYouItem.uid], to: 'done' }, { kind: 'owner' })

    // 3. Active unsettled worker defers rollover.
    const run = orchDb.runs.createRun({
      objective: 'fix',
      coordinatorHandle: `orca_session_id:${PATROL_GEN1}`,
      coordinatorPaneKey: null,
      coordinatorOrcaSessionId: PATROL_GEN1
    })
    const task = orchDb.tasks.createTask({ runId: run.id, spec: 'check' })
    const { dispatch } = orchDb.workerStarts.createStartingWorkerDispatch({
      creator: { kind: 'system' },
      maxDepth: 5,
      taskId: task.id,
      startOptions: {}
    })
    orchDb.workerAuthority.prepareStartingWorkerAuthority({
      dispatchId: dispatch.id,
      handle: 'term_patrol_w1',
      paneKey: 'tab_w:00000000-0000-4000-8000-000000000399',
      processIncarnation: 'inc-p1',
      hostScope: JSON.stringify({ kind: 'local', hostId: 'local' }),
      worktreeId: 'repo-1::/wt',
      terminalOwnership: 'created',
      effects: [],
      setupState: 'not_applicable'
    })
    orchDb.workerDispatches.markWorkerDispatchReady(dispatch.id)
    expect(
      await maybeRollOverBotAutomationChatLane(
        runtime,
        bot,
        patrolAuto,
        { trigger: 'scheduled' },
        dest,
        {
          now: NOW,
          stateDirectory: stateDir
        }
      )
    ).toBeNull()
    orchDb.workerReports.settleWorkerReport({
      taskId: task.id,
      dispatchId: dispatch.id,
      outcome: 'succeeded',
      result: JSON.stringify({ provenance: 'worker_report', outcome: 'succeeded' })
    })

    // 4. Manual owner message <24h ago defers default 120K rollover.
    const jdb2 = new SyncDatabase(dbPath)
    seedMsg(jdb2, PATROL_GEN1, {
      id: 'owner-msg-recent',
      seq: 4,
      ord: 3,
      at: NOW - 2 * 3_600_000,
      role: 'user',
      text: 'Hold this context while we debug.'
    })
    jdb2.close()
    expect(
      await maybeRollOverBotAutomationChatLane(
        runtime,
        bot,
        patrolAuto,
        { trigger: 'scheduled' },
        dest,
        {
          now: NOW,
          stateDirectory: stateDir
        }
      )
    ).toBeNull()

    // 5. Past 24h with all guards clear, real maybeRollOverBotAutomationChatLane executes resetLane and Dispatcher sends with takeaway!
    const sentToChats: { chatId: string; text: string; hasAutomationRun: boolean }[] = []
    const after25h = NOW + MANUAL_OWNER_MESSAGE_PROTECT_WINDOW_MS + 3_600_000
    const dispatcher = createBotAutomationDispatcher(
      {
        startConversation: vi.fn(),
        sendToSession: vi.fn(),
        sendToChat: vi.fn(),
        release: async () => {},
        homeOf: () => 'owner',
        rollOverScheduledChatLane: (b, auto, r, d) =>
          maybeRollOverBotAutomationChatLane(runtime, b, auto, r, d, {
            now: after25h,
            stateDirectory: stateDir,
            resetLane: async () => {
              const updated: BotLane = {
                ...laneState.lanes[0]!,
                currentChatId: PATROL_GEN2,
                version: 2,
                updatedAt: after25h
              }
              await runtime.requireStore().saveBotLane!(updated, 1)
              return updated
            }
          }),
        sendToBotChat: async (_b, chatId, text, fields) => {
          sentToChats.push({ chatId, text, hasAutomationRun: fields?.automationRun !== undefined })
          const receipt = {
            sessionId: chatId,
            clientMessageId: fields?.messageId ?? 'm1',
            fingerprint: 'fp1'
          }
          fields?.admitted?.(receipt)
          return receipt
        }
      },
      {
        watch: async () => ({
          next: async () => ({ outcome: 'success' as const, message: 'Done' }),
          dispose: () => {}
        }),
        deliver: async () => ({ status: 'completed' as const }),
        couldNotStart: vi.fn()
      }
    )

    const launched = await dispatcher({
      automation: patrolAuto,
      run: makeRun({
        id: 'run-patrol-7',
        automationId: patrolAuto.id,
        title: 'Patrol #7',
        status: 'pending',
        scheduledFor: after25h,
        createdAt: after25h,
        workspaceId: null
      }),
      target: {
        ok: true,
        cwd: root,
        bot,
        runsIn: 'chat',
        workspaceId: folderWorkspaceKey(bot.folderWorkspaceId)
      },
      gate: {
        check: () => {},
        accept: () => {},
        open: () => true,
        signal: new AbortController().signal
      }
    })

    expect(launched.chatSessionId).toBe(PATROL_GEN2)
    expect(sentToChats).toEqual([
      {
        chatId: PATROL_GEN2,
        text: `${patrolAuto.prompt}\n\n[Previous run takeaway]: Patrol takeaway: queue healthy, PR #128 merged.`,
        hasAutomationRun: true
      }
    ])
    expect(resolveActiveBotLaneChatId(runtime, bot, PATROL_GEN1)).toBe(PATROL_GEN2)
  })
})
