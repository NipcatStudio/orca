// @orca-isolated-worker -- Suite hooks own the temporary SQL worker bundle.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BOT_WORK_CHOICE_DEFAULTS } from '#shared/bots/settings/bot-work-choices'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { agentSessionConversationView } from '#shared/agent-session/lifecycle/leases/agent-session-conversation-view'
import {
  formatOrcaSessionAddress,
  type OrcaSessionId
} from '#shared/agent-session/identity/orca-session-address'
import { testOrcaSessionId } from '#shared/agent-session/identity/orca-session-address-test-fixture'
import type { AgentJournalRenderItem } from '#shared/agent-session/journal/agent-session-journal-types'
import type { Automation } from '#shared/automations/automation-definition'
import type { AutomationRun } from '#shared/automations/history/automation-run'
import { makeTestBot } from '#shared/bots/core/bot.test-fixture'
import type { BotLane, BotLaneStore } from '#shared/bots/bot-lanes'
import { folderWorkspaceKey } from '#shared/workspace/identity/workspace-scope'
import { runtimeBotAutomationSessions } from '../bots/runs/bot-automation-sessions'
import type { closeReplacedBotChat } from '../bots/chats/bot-chat-replacement'
import type { startBotSession } from '../bots/chats/bot-chat-session'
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
import { BOT_LANE_METHODS } from '../runtime/rpc/methods/bot-lanes'
import type { RpcContext } from '../runtime/rpc/core'
import SyncDatabase from '../sqlite/sync-database'
import { createBotAutomationDispatcher, type BotRunResults } from './bot-automation-launch'
import {
  maybeRollOverBotAutomationChatLane,
  resolveBotAutomationLaneMailTarget
} from './bot-automation-lane-rollover'
import {
  createRolloverTestHost,
  installStandaloneJournalReaderForTests
} from './bot-automation-rollover-host.test-fixture'
import { createAutomationLaunchGate } from './launch/automation-launch-gate'

const GEN1 = testOrcaSessionId('00000000-0000-4000-8000-000000000501')
const GEN2 = testOrcaSessionId('00000000-0000-4000-8000-000000000502')
const GEN3 = testOrcaSessionId('00000000-0000-4000-8000-000000000503')
const NOW = 1_780_000_000_000

function openOverBudgetDb(filePath: string, sessionId: string): SyncDatabase {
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
  return db
}

function insertUserRow(
  db: SyncDatabase,
  sessionId: string,
  ordinal: number,
  observedAt: number,
  origin?: 'automation-run'
): void {
  const item: AgentJournalRenderItem = {
    itemId: `u-${ordinal}`,
    revision: 1,
    sequence: 10 + ordinal,
    observedAt,
    body: {
      kind: 'message',
      role: 'user',
      ...(origin ? { origin } : {}),
      blocks: [{ type: 'text', text: `msg-${ordinal}` }]
    }
  }
  db.prepare(
    `INSERT INTO journal_items(
       session_id, epoch, item_id, ordinal, revision, sequence, sequence_index, owner_fence,
       hidden, root, turn_marker, wire_bytes, kind, message_role, turn_id,
       context_clear, lifecycle_state, context_window, command_entry, assistant_prose, payload_json
     ) VALUES (?, 'ep-1', ?, ?, 1, ?, 0, 1, 0, 1, 0, null, 'message', 'user', null, 0, null, 0, 0, 0, ?)`
  ).run(sessionId, `u-${ordinal}`, ordinal, 10 + ordinal, JSON.stringify(item))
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

describe('L2 remediation: rollover concurrency, working-item & >64-row protection, fail-closed safety, retired Gen-1 routing, and watcher leak prevention', () => {
  let root = ''
  let items: BotItemsStore | null = null
  let resetReaderPath: (() => void) | null = null
  const hostDisposers: (() => Promise<void>)[] = []
  const extraDisposers: (() => void)[] = []

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orca-rollover-safety-'))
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
    items = null
    rmSync(root, { recursive: true, force: true })
  })

  async function mountFixture(
    stateDir: string,
    options?: {
      busy?: (sessionId: string) => boolean
      rejectWork?: boolean
      onSend?: (sessionId: string) => void
      nextMinted?: readonly string[]
    }
  ) {
    const bot = makeTestBot({ id: 'bot-1', agent: 'antigravity', folderWorkspaceId: 'ws-1' })
    const localItems = BotItemsStore.open(':memory:')
    const localOrch = new OrchestrationDb(':memory:')
    items = localItems
    extraDisposers.push(() => {
      localItems.dispose()
      localOrch.close()
    })
    const records = new Map<
      string,
      {
        record: ReturnType<typeof agentSessionRecordFixture>
        view: ReturnType<typeof agentSessionConversationView>
      }
    >(
      [GEN1, GEN2, GEN3].map((id) => {
        const record = agentSessionRecordFixture({
          sessionId: id,
          provider: id === GEN1 ? 'codex' : 'antigravity',
          location: { workspaceId: folderWorkspaceKey('ws-1') }
        })
        return [id, { record, view: agentSessionConversationView(record) }]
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
    const nextMinted = [...(options?.nextMinted ?? [GEN2, GEN3])]
    let onCreatingSession: (() => void) | null = null

    const isBusy = (sessionId: string) => options?.busy?.(sessionId) === true
    const testHost = await createRolloverTestHost({
      stateDir,
      records,
      visibleSessionIds: () => [GEN1, GEN2, GEN3],
      isRetiredTab: (id) => closedSessions.includes(id),
      isVisibleTab: (id) => !closedSessions.includes(id),
      unreadableRecordFor: (id) => closedSessions.includes(id),
      isBusy,
      rejectCurrentWork: () => options?.rejectWork === true,
      onSend: options?.onSend
    })
    hostDisposers.push(testHost.dispose)

    const startSession: typeof startBotSession = async () => {
      onCreatingSession?.()
      return nextMinted.shift() ?? GEN3
    }
    const closeSession: typeof closeReplacedBotChat = async (
      _rt,
      sessionId,
      _close,
      admitClose
    ) => {
      if (admitClose && !admitClose({ sessionId, state: isBusy(sessionId) ? 'busy' : 'idle' })) {
        return { stopped: false, reason: 'busy' }
      }
      closedSessions.push(sessionId)
      return { stopped: true }
    }
    const resetWithSeams: typeof resetBotLane = (rt, targetBot, homeOf, slug, opts) =>
      resetBotLane(rt, targetBot, homeOf, slug, {
        ...opts,
        startSession,
        closeSession
      })

    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: controlled runtime seam for rollover & resetBotLane tests.
    const runtime = {
      bots: { assertEnabled: () => undefined, enabled: () => true, list: () => [bot] },
      lookAround: { botOfLook: () => null, botOfTidyUp: () => null },
      listAutomationRuns: () => [],
      ensureStructuredAgentSessionHost: async () => undefined,
      getExistingOrchestrationDb: () => localOrch,
      getOrchestrationDb: () => localOrch,
      requireStore: () => ({
        getBotLanes: () => laneState,
        saveBotLane: async (lane: BotLane, expectedVersion: number | null) => {
          const current = laneState.lanes.find((l) => l.id === lane.id)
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
      notifyBotsChanged: () => undefined
    } as unknown as OrcaRuntimeService

    return {
      bot,
      runtime,
      orchDb: localOrch,
      resetWithSeams,
      getLaneState: () => laneState,
      setLaneState: (next: BotLaneStore) => {
        laneState = next
      },
      closedSessions,
      setOnCreatingSession: (fn: (() => void) | null) => {
        onCreatingSession = fn
      }
    }
  }

  it('[P1-3, P1-4, P1-5] blocks rollover on working items (even with explicit threshold), paginates past 80+ automation messages, and fails closed on DB/index/currentWork errors', async () => {
    const stateDir = join(root, 'state-guards')
    mkdirSync(stateDir, { recursive: true })
    const dbPath = journalDomainDatabasePath(stateDir)
    const db = openOverBudgetDb(dbPath, GEN1)
    // Manual owner message 2 hours ago, followed by 80 (> 64!) scheduled automation-run user messages!
    insertUserRow(db, GEN1, 10, NOW - 2 * 3_600_000)
    for (let i = 1; i <= 80; i++) {
      insertUserRow(db, GEN1, 10 + i, NOW - 3_600_000 + i * 1_000, 'automation-run')
    }
    db.close()

    const { bot, runtime, resetWithSeams } = await mountFixture(stateDir)
    const auto = makePatrolAutomation()

    // 1. [P1-4] 80 automation messages do NOT hide the 2h-old manual owner message -> rollover deferred!
    expect(
      await maybeRollOverBotAutomationChatLane(
        runtime,
        bot,
        auto,
        { trigger: 'scheduled' },
        { chosenChat: GEN1, home: 'owner' },
        { now: NOW, stateDirectory: stateDir, resetLane: resetWithSeams }
      )
    ).toBeNull()

    // 2. [P1-3] Explicit maxReuseContextTokens > 0 lifts the 24h manual window, EXCEPT when a `working` item exists!
    const { uid } = items!.add(
      {
        ownerBotId: bot.id,
        chatId: GEN1,
        laneId: 'lane-patrol',
        source: { kind: 'chat', title: 'Patrol' },
        title: 'Active investigation',
        status: 'working',
        links: []
      },
      { kind: 'bot', botId: bot.id, chatId: GEN1 }
    )
    expect(
      await maybeRollOverBotAutomationChatLane(
        runtime,
        bot,
        makePatrolAutomation({ maxReuseContextTokens: 80_000 }),
        { trigger: 'scheduled' },
        { chosenChat: GEN1, home: 'owner' },
        { now: NOW, stateDirectory: stateDir, resetLane: resetWithSeams }
      )
    ).toBeNull()

    // Close the working item -> explicit maxReuseContextTokens: 80_000 now safely rolls over once!
    items!.set(uid, { status: 'done' }, { kind: 'bot', botId: bot.id, chatId: GEN1 })
    const rolled = await maybeRollOverBotAutomationChatLane(
      runtime,
      bot,
      makePatrolAutomation({ maxReuseContextTokens: 80_000 }),
      { trigger: 'scheduled' },
      { chosenChat: GEN1, home: 'owner' },
      { now: NOW, stateDirectory: stateDir, resetLane: resetWithSeams }
    )
    expect(rolled?.chatId).toBe(GEN2)

    // 3. [P1-5] Fail-closed when journal DB is missing, index is dropped, or currentWork rejects.
    const missingDir = join(root, 'missing-journal-dir')
    expect(
      await maybeRollOverBotAutomationChatLane(
        runtime,
        bot,
        makePatrolAutomation({ maxReuseContextTokens: 80_000 }),
        { trigger: 'scheduled' },
        { chosenChat: GEN2, home: 'owner' },
        { now: NOW, stateDirectory: missingDir, resetLane: resetWithSeams }
      )
    ).toBeNull()

    const brokenDir = join(root, 'broken-index-dir')
    mkdirSync(brokenDir, { recursive: true })
    const brokenDb = openOverBudgetDb(journalDomainDatabasePath(brokenDir), GEN2)
    brokenDb.exec('DROP INDEX journal_items_user_message')
    brokenDb.close()
    expect(
      await maybeRollOverBotAutomationChatLane(
        runtime,
        bot,
        makePatrolAutomation({ maxReuseContextTokens: 80_000 }),
        { trigger: 'scheduled' },
        { chosenChat: GEN2, home: 'owner' },
        { now: NOW, stateDirectory: brokenDir, resetLane: resetWithSeams }
      )
    ).toBeNull()

    const rejectDir = join(root, 'reject-work-dir')
    mkdirSync(rejectDir, { recursive: true })
    openOverBudgetDb(journalDomainDatabasePath(rejectDir), GEN1).close()
    const rejectFixture = await mountFixture(rejectDir, { rejectWork: true })
    expect(
      await maybeRollOverBotAutomationChatLane(
        rejectFixture.runtime,
        rejectFixture.bot,
        makePatrolAutomation({ maxReuseContextTokens: 80_000 }),
        { trigger: 'scheduled' },
        { chosenChat: GEN1, home: 'owner' },
        { now: NOW, stateDirectory: rejectDir, resetLane: rejectFixture.resetWithSeams }
      )
    ).toBeNull()
  })

  it('[P1-2] defers rollover without swapping pointers or evicting when session becomes busy mid-reset, serializes concurrent dual rollovers, and saves defaults without evicting on busy bots.lane.update', async () => {
    const stateDir = join(root, 'state-p1-2')
    mkdirSync(stateDir, { recursive: true })
    const dbPath = journalDomainDatabasePath(stateDir)
    const db = openOverBudgetDb(dbPath, GEN1)
    db.prepare(
      `INSERT INTO journal_chat_state(session_id, workspace_id, epoch, last_sequence, highest_fence)
       VALUES (?, 'ws-1', 'ep-1', 1000, 1)`
    ).run(GEN2)
    db.close()

    let busy = false
    const fixture = await mountFixture(stateDir, { busy: (id) => id === GEN1 && busy })

    // 1. Session goes busy asynchronously right as startSession creates GEN2 -> GEN1 is NOT closed, pointer stays GEN1, unused GEN2 IS closed!
    fixture.setOnCreatingSession(() => {
      busy = true
    })
    const abortedByBusy = await maybeRollOverBotAutomationChatLane(
      fixture.runtime,
      fixture.bot,
      makePatrolAutomation({ maxReuseContextTokens: 80_000 }),
      { trigger: 'scheduled' },
      { chosenChat: GEN1, home: 'owner' },
      { now: NOW, stateDirectory: stateDir, resetLane: fixture.resetWithSeams }
    )
    expect(abortedByBusy).toBeNull()
    expect(fixture.getLaneState().lanes[0]?.currentChatId).toBe(GEN1)
    expect(fixture.closedSessions).not.toContain(GEN1)
    expect(fixture.closedSessions).toContain(GEN2)

    // 2. bots.lane.update with resetIfChanged: true while busy saves new defaults and returns resetDeferredBusy: true without evicting GEN1!
    const updateMethod = BOT_LANE_METHODS.find((m) => m.name === 'bots.lane.update')!
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: fixture RpcContext for direct bots.lane.update handler invocation.
    const rpcContext = {
      runtime: fixture.runtime,
      caller: { kind: 'localRenderer' }
    } as unknown as RpcContext
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: tests RPC handler directly against fixture runtime.
    const rpcResult = (await updateMethod.handler(
      {
        botId: fixture.bot.id,
        slug: 'patrol',
        defaults: { agent: 'antigravity', model: 'gemini-3-pro' },
        resetIfChanged: true
      },
      rpcContext
    )) as {
      resetDeferredBusy?: boolean
      defaults?: { model?: string }
      currentChatId: string | null
    }
    expect(rpcResult.resetDeferredBusy).toBe(true)
    expect(rpcResult.defaults?.model).toBe('gemini-3-pro')
    expect(rpcResult.currentChatId).toBe(GEN1)
    expect(fixture.closedSessions).not.toContain(GEN1)

    // 3. Concurrent dual-rollover race once idle: only ONE reset commits (GEN1 -> GEN3), second sees version conflict!
    fixture.setOnCreatingSession(null)
    busy = false
    let resetCalls = 0
    const countedReset: typeof resetBotLane = async (...args) => {
      resetCalls += 1
      return fixture.resetWithSeams(...args)
    }
    const [r1, r2] = await Promise.all([
      maybeRollOverBotAutomationChatLane(
        fixture.runtime,
        fixture.bot,
        makePatrolAutomation({ maxReuseContextTokens: 80_000 }),
        { trigger: 'scheduled' },
        { chosenChat: GEN1, home: 'owner' },
        { now: NOW, stateDirectory: stateDir, resetLane: countedReset }
      ),
      maybeRollOverBotAutomationChatLane(
        fixture.runtime,
        fixture.bot,
        makePatrolAutomation({ maxReuseContextTokens: 80_000 }),
        { trigger: 'scheduled' },
        { chosenChat: GEN1, home: 'owner' },
        { now: NOW, stateDirectory: stateDir, resetLane: countedReset }
      )
    ])
    const succeeded = [r1, r2].filter((r) => r !== null)
    expect(succeeded).toHaveLength(1)
    expect(succeeded[0]?.chatId).toBe(GEN3)
    expect(resetCalls).toBe(2)
    expect(fixture.getLaneState().lanes[0]?.currentChatId).toBe(GEN3)
  })

  it('[P1-8 & P2-13] routes to active Gen-2 even when retired Gen-1 is reopened & reachable, and leaks 0 turn watchers when rollover or send fails', async () => {
    const stateDir = join(root, 'state-p1-8')
    mkdirSync(stateDir, { recursive: true })
    openOverBudgetDb(journalDomainDatabasePath(stateDir), GEN2).close()

    const sentTo: string[] = []
    const fixture = await mountFixture(stateDir, {
      onSend: (id) => {
        sentTo.push(id)
      }
    })
    // Retire GEN1 into memberships with GEN2 as currentChatId, while GEN1 remains open & reachable in host conversations!
    fixture.setLaneState({
      lanes: [{ ...fixture.getLaneState().lanes[0]!, currentChatId: GEN2, version: 2 }],
      memberships: [
        {
          laneId: 'lane-patrol',
          chatId: GEN1,
          generation: 1,
          status: 'retired',
          startedAt: 1,
          retiredAt: 2
        },
        { laneId: 'lane-patrol', chatId: GEN2, generation: 2, status: 'current', startedAt: 2 }
      ]
    })

    const resolvedTarget = await resolveBotAutomationLaneMailTarget(
      fixture.runtime,
      fixture.bot,
      GEN1
    )
    expect(resolvedTarget).toMatchObject({
      handledByLane: true,
      target: { sessionId: GEN2 }
    })

    const sessions = runtimeBotAutomationSessions(fixture.runtime)
    // Even though automation still references retired GEN1 (and GEN1 is open!), delivery MUST land on GEN2!
    const delivered = await sessions.sendToBotChat(fixture.bot, GEN1, 'Run patrol')
    expect(delivered.sessionId).toBe(GEN2)
    expect(sentTo).toEqual([GEN2])

    // [P2-13] Zero turn-watcher leak when rollOverScheduledChatLane throws OR when sendToBotChat throws!
    let activeWatchers = 0
    const results: BotRunResults = {
      watch: async () => {
        activeWatchers += 1
        let disposed = false
        return {
          next: async () => ({ outcome: 'success', message: 'ok' }),
          dispose: () => {
            if (!disposed) {
              disposed = true
              activeWatchers -= 1
            }
          }
        }
      },
      deliver: async () => ({ status: 'completed' }),
      couldNotStart: () => undefined
    }
    const auto = makePatrolAutomation()
    const run: AutomationRun = {
      id: 'run-leak-check',
      automationId: auto.id,
      title: 'Patrol',
      trigger: 'scheduled',
      status: 'dispatched',
      scheduledFor: NOW,
      createdAt: NOW,
      startedAt: NOW,
      dispatchedAt: NOW,
      sessionKind: 'chat',
      chatSessionId: null,
      workspaceId: 'folder:ws-1',
      terminalSessionId: null,
      terminalPaneKey: null,
      terminalPtyId: null,
      outputSnapshot: null,
      precheckResult: null,
      usage: null,
      error: null
    }

    const failingDispatcher = createBotAutomationDispatcher(
      {
        ...sessions,
        rollOverScheduledChatLane: async () => {
          throw new Error('simulated sqlite budget read failure')
        },
        sendToBotChat: async () => {
          throw new Error('simulated send failure')
        }
      },
      results,
      undefined,
      () => BOT_WORK_CHOICE_DEFAULTS
    )
    const gate = createAutomationLaunchGate(() => true)
    await expect(
      failingDispatcher({
        automation: auto,
        run,
        target: {
          ok: true,
          bot: fixture.bot,
          runsIn: 'chat',
          workspaceId: 'folder:ws-1',
          cwd: root
        },
        gate
      })
    ).rejects.toThrow('simulated send failure')
    expect(activeWatchers).toBe(0)
  })

  type DirectChatDebtKind = 'open-request' | 'unread-mail'

  function addDirectChatDebt(
    orchDb: OrchestrationDb,
    sessionId: OrcaSessionId,
    kind: DirectChatDebtKind,
    id: string
  ): void {
    const address = formatOrcaSessionAddress(sessionId)
    if (kind === 'unread-mail') {
      orchDb.messages.insertMessage({
        id,
        from: 'run:peer',
        to: address,
        subject: 'Unread direct mail',
        body: 'Still unread'
      })
      expect(
        orchDb.db.prepare('SELECT 1 FROM messages WHERE id = ? AND read = 0').get(id)
      ).toBeDefined()
      return
    }
    const admitted = orchDb.botRequests.admitBotRequest({
      rootKey: id,
      fromBotId: 'bot-1',
      toBotId: 'bot-peer',
      purpose: 'handoff',
      depth: 1,
      record: '{}',
      message: {
        id,
        from: address,
        to: 'bot:bot-peer',
        subject: 'Open handoff',
        body: 'Still unsettled',
        type: 'handoff'
      }
    })
    expect(admitted.kind).toBe('sent')
    expect(
      orchDb.db.prepare('SELECT 1 FROM open_bot_requests WHERE from_handle = ?').get(address)
    ).toBeDefined()
  }

  async function mountRetiredGen1IntoCurrentGen2(stateDir: string) {
    mkdirSync(stateDir, { recursive: true })
    openOverBudgetDb(journalDomainDatabasePath(stateDir), GEN2).close()
    const fixture = await mountFixture(stateDir, { nextMinted: [GEN3] })
    fixture.setLaneState({
      lanes: [{ ...fixture.getLaneState().lanes[0]!, currentChatId: GEN2, version: 2 }],
      memberships: [
        {
          laneId: 'lane-patrol',
          chatId: GEN1,
          generation: 1,
          status: 'retired',
          startedAt: 1,
          retiredAt: 2
        },
        { laneId: 'lane-patrol', chatId: GEN2, generation: 2, status: 'current', startedAt: 2 }
      ]
    })
    return fixture
  }

  it('[retired-debt] rolls over current Gen-2 despite stale direct debt on retired Gen-1', async () => {
    const stateDir = join(root, 'state-retired-debt')
    const fixture = await mountRetiredGen1IntoCurrentGen2(stateDir)
    addDirectChatDebt(fixture.orchDb, GEN1, 'open-request', 'msg-retired-open-request')
    addDirectChatDebt(fixture.orchDb, GEN1, 'unread-mail', 'msg-retired-unread-mail')
    const auto = makePatrolAutomation({
      bot: {
        botId: fixture.bot.id,
        runsIn: 'chat',
        resultsTo: 'chat',
        chat: { sessionId: GEN2, title: 'Patrol' }
      }
    })

    const rolled = await maybeRollOverBotAutomationChatLane(
      fixture.runtime,
      fixture.bot,
      auto,
      { trigger: 'scheduled' },
      { chosenChat: GEN2, home: 'owner' },
      { now: NOW, stateDirectory: stateDir, resetLane: fixture.resetWithSeams }
    )

    expect(rolled?.chatId).toBe(GEN3)
    expect(fixture.getLaneState().lanes[0]?.currentChatId).toBe(GEN3)
    expect(fixture.closedSessions).toContain(GEN2)
    expect(fixture.closedSessions).not.toContain(GEN1)
  })

  it('[current-debt] still defers current Gen-2 rollover on its own open request or unread mail', async () => {
    for (const kind of ['open-request', 'unread-mail'] as const) {
      const stateDir = join(root, `state-current-debt-${kind}`)
      const fixture = await mountRetiredGen1IntoCurrentGen2(stateDir)
      addDirectChatDebt(fixture.orchDb, GEN1, 'open-request', `msg-retired-${kind}`)
      addDirectChatDebt(fixture.orchDb, GEN2, kind, `msg-current-${kind}`)
      const auto = makePatrolAutomation({
        bot: {
          botId: fixture.bot.id,
          runsIn: 'chat',
          resultsTo: 'chat',
          chat: { sessionId: GEN2, title: 'Patrol' }
        }
      })

      const rolled = await maybeRollOverBotAutomationChatLane(
        fixture.runtime,
        fixture.bot,
        auto,
        { trigger: 'scheduled' },
        { chosenChat: GEN2, home: 'owner' },
        { now: NOW, stateDirectory: stateDir, resetLane: fixture.resetWithSeams }
      )

      expect(rolled).toBeNull()
      expect(fixture.getLaneState().lanes[0]?.currentChatId).toBe(GEN2)
      expect(fixture.closedSessions).toEqual([])
    }
  })

  function addRetiredActiveWork(orchDb: OrchestrationDb, kind: 'coordinator-run' | 'worker'): void {
    const run = orchDb.runs.createRun({
      objective: 'Unsettled retired patrol work',
      coordinatorHandle: null,
      coordinatorPaneKey: null,
      ...(kind === 'coordinator-run' ? { coordinatorOrcaSessionId: GEN1 } : {})
    })
    const task = orchDb.tasks.createTask({ runId: run.id, spec: 'Unsettled legacy task' })
    if (kind === 'coordinator-run') {
      return
    }
    const { dispatch } = orchDb.workerStarts.createStartingWorkerDispatch({
      creator: { kind: 'session', orcaSessionId: GEN1 },
      maxDepth: 5,
      taskId: task.id,
      startOptions: {}
    })
    orchDb.workerAuthority.prepareStartingWorkerAuthority({
      dispatchId: dispatch.id,
      handle: 'term_retired_w1',
      paneKey: 'tab_w:00000000-0000-4000-8000-000000000709',
      processIncarnation: 'inc-retired-1',
      hostScope: JSON.stringify({ kind: 'local', hostId: 'local' }),
      worktreeId: 'repo-1::/wt',
      terminalOwnership: 'created',
      effects: [],
      setupState: 'not_applicable'
    })
    orchDb.workerDispatches.markWorkerDispatchReady(dispatch.id)
  }

  it('[retired-active-work] still defers rollover when retired Gen-1 holds an open Run or Worker', async () => {
    for (const kind of ['coordinator-run', 'worker'] as const) {
      const stateDir = join(root, `state-retired-active-${kind}`)
      const fixture = await mountRetiredGen1IntoCurrentGen2(stateDir)
      addDirectChatDebt(fixture.orchDb, GEN1, 'open-request', `msg-retired-open-${kind}`)
      addDirectChatDebt(fixture.orchDb, GEN1, 'unread-mail', `msg-retired-unread-${kind}`)
      addRetiredActiveWork(fixture.orchDb, kind)
      const auto = makePatrolAutomation({
        bot: {
          botId: fixture.bot.id,
          runsIn: 'chat',
          resultsTo: 'chat',
          chat: { sessionId: GEN2, title: 'Patrol' }
        }
      })

      const rolled = await maybeRollOverBotAutomationChatLane(
        fixture.runtime,
        fixture.bot,
        auto,
        { trigger: 'scheduled' },
        { chosenChat: GEN2, home: 'owner' },
        { now: NOW, stateDirectory: stateDir, resetLane: fixture.resetWithSeams }
      )

      expect(rolled).toBeNull()
      expect(fixture.getLaneState().lanes[0]?.currentChatId).toBe(GEN2)
      expect(fixture.closedSessions).toEqual([])
    }
  })
})
