// @orca-isolated-worker -- Suite hooks own the temporary SQL worker bundle.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { testOrcaSessionId } from '#shared/agent-session/identity/orca-session-address-test-fixture'
import type { AgentJournalRenderItem } from '#shared/agent-session/journal/agent-session-journal-types'
import { agentSessionConversationView } from '#shared/agent-session/lifecycle/leases/agent-session-conversation-view'
import type { Automation } from '#shared/automations/automation-definition'
import { makeTestBot } from '#shared/bots/core/bot.test-fixture'
import type { BotLane, BotLaneStore } from '#shared/bots/bot-lanes'
import { folderWorkspaceKey } from '#shared/workspace/identity/workspace-scope'
import { runtimeBotAutomationSessions } from '../bots/runs/bot-automation-sessions'
import type { startBotSession } from '../bots/chats/bot-chat-session'
import { BotItemWriteRevisions } from '../bots/items/bot-item-write-revisions'
import { BotItemsStore } from '../bots/items/bot-items-store'
import { resetBotLane } from '../bots/bot-lanes'
import { journalDomainDatabasePath } from '../native-chat/agent-session-journal/database/journal-host-database'
import { migrateJournalDomainSchema } from '../native-chat/agent-session-journal/database/journal-domain-schema'
import {
  getStructuredAgentSessionHost,
  setStructuredAgentSessionHost
} from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { agentSessionRecordFixture } from '../native-chat/testing/agent-session-record-test-fixture'
import { replaceBotLane } from '../persistence/loading-store/bot-state/bot-lane-state'
import { ProfileStateWriterError } from '../persistence/profile-state/writer/profile-state-writer-errors'
import { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import '../runtime/orchestration/db/contract-constants'
import '../runtime/orchestration/db/dispatch-row-writer'
import { handOverCoordinatorChatRuns } from '../runtime/orchestration/db/runs/run-coordinator-handover'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import SyncDatabase from '../sqlite/sync-database'
import { maybeRollOverBotAutomationChatLane } from './bot-automation-lane-rollover'
import {
  createRolloverTestHost,
  installStandaloneJournalReaderForTests
} from './bot-automation-rollover-host.test-fixture'
import { AutomationRetryableStartError } from './launch/automation-launch'

const GEN1 = testOrcaSessionId('00000000-0000-4000-8000-000000000601')
const GEN2 = testOrcaSessionId('00000000-0000-4000-8000-000000000602')
const GEN3 = testOrcaSessionId('00000000-0000-4000-8000-000000000603')
const GEN4 = testOrcaSessionId('00000000-0000-4000-8000-000000000604')
const NOW = 1_785_000_000_000

function seedOverBudgetJournal(filePath: string, sessionIds: readonly string[]): void {
  const db = new SyncDatabase(filePath)
  try {
    db.pragma('journal_mode = WAL')
    migrateJournalDomainSchema(db)
    for (const sessionId of sessionIds) {
      db.prepare(
        `INSERT INTO journal_chat_state(session_id, workspace_id, epoch, last_sequence, highest_fence)
         VALUES (?, ?, 'ep-1', 1000, 1)`
      ).run(sessionId, folderWorkspaceKey('ws-1'))
      const turnItem: AgentJournalRenderItem = {
        itemId: `turn-over-${sessionId}`,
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
                inputTokens: 140_000,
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
         ) VALUES (?, 'ep-1', ?, 1, 1, 5, 0, 1, 0, 1, 1, null, 'turn', null, 't-over', 0, 'completed', 1, 0, 0, ?)`
      ).run(sessionId, turnItem.itemId, JSON.stringify(turnItem))
    }
  } finally {
    db.close()
  }
}

function makeScheduledAutomation(overrides: Partial<Automation> = {}): Automation {
  return {
    id: 'auto-r3',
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

describe('Item 133 R3 adversarial regressions (P1-A through P1-E)', () => {
  let root = ''
  let items: BotItemsStore | null = null
  let orchDb: OrchestrationDb | null = null
  let resetReaderPath: (() => void) | null = null
  const hostDisposers: (() => Promise<void>)[] = []
  const storeDisposers: (() => void)[] = []

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orca-r3-regressions-'))
    resetReaderPath = installStandaloneJournalReaderForTests()
  })

  afterEach(async () => {
    while (hostDisposers.length > 0) {
      await hostDisposers.pop()!()
    }
    while (storeDisposers.length > 0) {
      storeDisposers.pop()!()
    }
    setStructuredAgentSessionHost(null)
    resetReaderPath?.()
    resetReaderPath = null
    items = null
    orchDb = null
    rmSync(root, { recursive: true, force: true })
  })

  async function mountRealCloseFixture(
    stateDir: string,
    config?: {
      slug?: string
      busy?: (sessionId: string) => boolean
      unreadableRecordFor?: (id: string) => boolean
      throwOnGetRecordFor?: (id: string) => boolean
      beforeAdmitClose?: (sessionId: string) => void
      onSaveBotLane?: (lane: BotLane, expectedVersion: number | null) => void
      onGetBotLanes?: () => void
      onEnsureHost?: () => Promise<void> | void
    }
  ) {
    const slug = config?.slug ?? 'patrol'
    const bot = makeTestBot({
      id: 'bot-1',
      agent: 'antigravity',
      folderWorkspaceId: 'ws-1',
      ...(slug === 'home' ? { chatSessionId: GEN1 } : {})
    })
    const localItems = BotItemsStore.open(':memory:')
    const localOrch = new OrchestrationDb(':memory:')
    items = localItems
    orchDb = localOrch
    storeDisposers.push(() => {
      localItems.dispose()
      localOrch.close()
    })
    const closedOrHidden: string[] = []
    const sentTo: string[] = []
    const mintedQueue = [GEN2, GEN3, GEN4]

    const records = new Map<
      string,
      {
        record: ReturnType<typeof agentSessionRecordFixture>
        view: ReturnType<typeof agentSessionConversationView>
      }
    >(
      [GEN1, GEN2, GEN3, GEN4].map((id) => {
        const base = agentSessionRecordFixture({
          sessionId: id,
          provider: 'antigravity',
          location: { workspaceId: folderWorkspaceKey('ws-1') }
        })
        const record = {
          ...base,
          lease: { ...base.lease, ownerClaim: null }
        }
        return [id, { record, view: agentSessionConversationView(record) }]
      })
    )

    let laneState: BotLaneStore = {
      lanes: [
        {
          id: `lane-${slug}`,
          botId: bot.id,
          homeOf: 'owner',
          slug,
          name: slug === 'home' ? 'Home' : 'Patrol',
          purpose: 'R3 test lane',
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
        { laneId: `lane-${slug}`, chatId: GEN1, generation: 1, status: 'current', startedAt: 1 }
      ]
    }

    const recordHiddenOrClosed = (id: string) => {
      if (!closedOrHidden.includes(id)) {
        closedOrHidden.push(id)
      }
    }

    const testHost = await createRolloverTestHost({
      stateDir,
      records,
      visibleSessionIds: () =>
        [GEN1, GEN2, GEN3, GEN4].filter((id) => !closedOrHidden.includes(id)),
      isRetiredTab: (id) => closedOrHidden.includes(id),
      isVisibleTab: (id) => !closedOrHidden.includes(id),
      isBusy: (id) => config?.busy?.(id) === true,
      unreadableRecordFor: config?.unreadableRecordFor,
      throwOnGetRecordFor: config?.throwOnGetRecordFor,
      beforeAdmitClose: config?.beforeAdmitClose,
      onCloseRecorded: (id) => recordHiddenOrClosed(id),
      onTabHidden: (id) => recordHiddenOrClosed(id),
      onSend: (id) => {
        sentTo.push(id)
      }
    })
    hostDisposers.push(testHost.dispose)

    const startSession: typeof startBotSession = async () => mintedQueue.shift() ?? GEN4

    // Uses REAL closeReplacedBotChat -> REAL closeStructuredAgentSessionChild -> host.close!
    const resetWithRealClose: typeof resetBotLane = (rt, targetBot, homeOf, laneSlug, opts) =>
      resetBotLane(rt, targetBot, homeOf, laneSlug, {
        ...opts,
        startSession
      })

    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: controlled runtime seam exercising real lane/close/session modules.
    const runtime = {
      bots: { assertEnabled: () => undefined, enabled: () => true, list: () => [bot] },
      lookAround: { botOfLook: () => null, botOfTidyUp: () => null },
      listAutomationRuns: () => [],
      ensureStructuredAgentSessionHost: async () => {
        await config?.onEnsureHost?.()
      },
      getExistingOrchestrationDb: () => localOrch,
      getOrchestrationDb: () => localOrch,
      requireStore: () => ({
        getBotLanes: () => {
          config?.onGetBotLanes?.()
          return laneState
        },
        saveBotLane: async (lane: BotLane, expectedVersion: number | null) => {
          config?.onSaveBotLane?.(lane, expectedVersion)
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
      startSession,
      resetWithRealClose,
      closedOrHidden,
      sentTo,
      admitSessionSend: testHost.admitSessionSend,
      disposeHost: testHost.dispose,
      getLaneState: () => laneState,
      setLaneState: (next: BotLaneStore) => {
        laneState = next
      }
    }
  }

  it('[P1-A] blocks Home and Topic rollover on handed-over active Runs and undispatched ready Tasks without closing or unbinding the coordinator', async () => {
    const stateDir = join(root, 'p1-a-home')
    mkdirSync(stateDir, { recursive: true })
    seedOverBudgetJournal(journalDomainDatabasePath(stateDir), [GEN1, GEN2, GEN3])

    const homeFix = await mountRealCloseFixture(stateDir, { slug: 'home' })
    // Side chat GEN3 creates a Run and a session-created ready Worker, then hands the Run over to Home GEN1!
    const handedRun = orchDb!.runs.createRun({
      objective: 'Side chat worker handed to Home',
      coordinatorHandle: null,
      coordinatorPaneKey: null,
      coordinatorOrcaSessionId: GEN3
    })
    const workerTask = orchDb!.tasks.createTask({ runId: handedRun.id, spec: 'background fix' })
    const { dispatch } = orchDb!.workerStarts.createStartingWorkerDispatch({
      creator: { kind: 'session', orcaSessionId: GEN3 },
      maxDepth: 5,
      taskId: workerTask.id,
      startOptions: {}
    })
    orchDb!.workerAuthority.prepareStartingWorkerAuthority({
      dispatchId: dispatch.id,
      handle: 'term_handed_w1',
      paneKey: 'tab_w:00000000-0000-4000-8000-000000000699',
      processIncarnation: 'inc-handed-1',
      hostScope: JSON.stringify({ kind: 'local', hostId: 'local' }),
      worktreeId: 'repo-1::/wt',
      terminalOwnership: 'created',
      effects: [],
      setupState: 'not_applicable'
    })
    orchDb!.workerDispatches.markWorkerDispatchReady(dispatch.id)
    expect(handOverCoordinatorChatRuns(orchDb!, GEN3, GEN1)).toBe(true)
    expect(orchDb!.runs.getRun(handedRun.id)?.coordinator_orca_session_id).toBe(GEN1)
    expect(orchDb!.dispatches.getDispatchContextById(dispatch.id)?.creator_orca_session_id).toBe(
      GEN3
    )

    const homeAutoExplicit = makeScheduledAutomation({
      maxReuseContextTokens: 120_000,
      bot: {
        botId: homeFix.bot.id,
        runsIn: 'chat',
        resultsTo: 'chat',
        chat: { sessionId: GEN1, title: 'Home' }
      }
    })
    const homeAutoImplicit = makeScheduledAutomation({
      maxReuseContextTokens: 120_000,
      bot: { botId: homeFix.bot.id, runsIn: 'chat', resultsTo: 'chat' }
    })

    // Both explicit Home (`chosenChat: GEN1`) and implicit Home (`chosenChat: undefined`) MUST defer rollover!
    expect(
      await maybeRollOverBotAutomationChatLane(
        homeFix.runtime,
        homeFix.bot,
        homeAutoExplicit,
        { trigger: 'scheduled' },
        { chosenChat: GEN1, home: 'owner' },
        { now: NOW, stateDirectory: stateDir, resetLane: homeFix.resetWithRealClose }
      )
    ).toBeNull()
    expect(
      await maybeRollOverBotAutomationChatLane(
        homeFix.runtime,
        homeFix.bot,
        homeAutoImplicit,
        { trigger: 'scheduled' },
        { chosenChat: undefined, home: 'owner' },
        { now: NOW, stateDirectory: stateDir, resetLane: homeFix.resetWithRealClose }
      )
    ).toBeNull()
    expect(homeFix.closedOrHidden).toEqual([])
    expect(homeFix.getLaneState().lanes[0]?.currentChatId).toBe(GEN1)
    expect(orchDb!.runs.getRun(handedRun.id)?.coordinator_orca_session_id).toBe(GEN1)

    // Topic Lane directly coordinating an undispatched `ready` Task MUST also defer rollover without moving or unbinding!
    const topicStateDir = join(root, 'p1-a-topic')
    mkdirSync(topicStateDir, { recursive: true })
    seedOverBudgetJournal(journalDomainDatabasePath(topicStateDir), [GEN1, GEN2, GEN3])
    const topicFix = await mountRealCloseFixture(topicStateDir, { slug: 'patrol' })
    const undispatchedRun = orchDb!.runs.createRun({
      objective: 'Undispatched ready task',
      coordinatorHandle: null,
      coordinatorPaneKey: null,
      coordinatorOrcaSessionId: GEN1
    })
    orchDb!.tasks.createTask({ runId: undispatchedRun.id, spec: 'pending ready task' })

    expect(
      await maybeRollOverBotAutomationChatLane(
        topicFix.runtime,
        topicFix.bot,
        makeScheduledAutomation({ maxReuseContextTokens: 120_000 }),
        { trigger: 'scheduled' },
        { chosenChat: GEN1, home: 'owner' },
        { now: NOW, stateDirectory: topicStateDir, resetLane: topicFix.resetWithRealClose }
      )
    ).toBeNull()
    expect(topicFix.closedOrHidden).toEqual([])
    expect(topicFix.getLaneState().lanes[0]?.currentChatId).toBe(GEN1)
    expect(orchDb!.runs.getRun(undispatchedRun.id)?.coordinator_orca_session_id).toBe(GEN1)
  })

  it('[P1-B] refuses to close G1 when a working Item, Worker Dispatch, or manual owner message lands right before host.close admitClose', async () => {
    for (const kind of ['working-item', 'worker-dispatch', 'manual-owner-message'] as const) {
      const stateDir = join(root, `p1-b-${kind}`)
      mkdirSync(stateDir, { recursive: true })
      const dbPath = journalDomainDatabasePath(stateDir)
      seedOverBudgetJournal(dbPath, [GEN1, GEN2])

      let injected = false
      const fix = await mountRealCloseFixture(stateDir, {
        beforeAdmitClose: (closingId) => {
          if (closingId !== GEN1 || injected) {
            return
          }
          injected = true
          if (kind === 'working-item') {
            items!.add(
              {
                ownerBotId: 'bot-1',
                chatId: GEN1,
                laneId: 'lane-patrol',
                source: { kind: 'chat', title: 'Patrol' },
                title: 'Late working item',
                status: 'working',
                links: []
              },
              { kind: 'bot', botId: 'bot-1', chatId: GEN1 }
            )
            fix.runtime.botItems.itemWrites.bump()
          } else if (kind === 'worker-dispatch') {
            const run = orchDb!.runs.createRun({
              objective: 'Late worker dispatch',
              coordinatorHandle: null,
              coordinatorPaneKey: null,
              coordinatorOrcaSessionId: GEN1
            })
            const task = orchDb!.tasks.createTask({ runId: run.id, spec: 'late worker' })
            orchDb!.workerStarts.createStartingWorkerDispatch({
              creator: { kind: 'session', orcaSessionId: GEN1 },
              maxDepth: 5,
              taskId: task.id,
              startOptions: {}
            })
          } else {
            fix.admitSessionSend(GEN1)
          }
        }
      })

      const rolled = await maybeRollOverBotAutomationChatLane(
        fix.runtime,
        fix.bot,
        // Default 120K threshold (no explicit override) so 24h manual owner protection is active too.
        makeScheduledAutomation(),
        { trigger: 'scheduled' },
        { chosenChat: GEN1, home: 'owner' },
        { now: NOW, stateDirectory: stateDir, resetLane: fix.resetWithRealClose }
      )
      expect(injected).toBe(true)
      expect(rolled).toBeNull()
      expect(fix.getLaneState().lanes[0]?.currentChatId).toBe(GEN1)
      expect(fix.closedOrHidden).not.toContain(GEN1)
      expect(fix.closedOrHidden).toEqual([GEN2])

      await fix.disposeHost()
    }
  })

  it('[P1-C] keeps G1 open when saveBotLane fails with lane_version_conflict (closing only G2) and preserves both on indeterminate write failure', async () => {
    const stateDir = join(root, 'p1-c')
    mkdirSync(stateDir, { recursive: true })
    seedOverBudgetJournal(journalDomainDatabasePath(stateDir), [GEN1, GEN2, GEN3])

    let failMode: 'conflict' | 'indeterminate' = 'conflict'
    const fix = await mountRealCloseFixture(stateDir, {
      onSaveBotLane: () => {
        if (failMode === 'conflict') {
          throw new Error('lane_version_conflict')
        }
        throw new ProfileStateWriterError('unknown', 'commit unknown', 'indeterminate')
      }
    })

    // 1. Deterministic `lane_version_conflict` via rollover / outer resetBotLane: G1 is NEVER closed, ONLY candidate G2 is closed!
    const rolled = await maybeRollOverBotAutomationChatLane(
      fix.runtime,
      fix.bot,
      makeScheduledAutomation({ maxReuseContextTokens: 80_000 }),
      { trigger: 'scheduled' },
      { chosenChat: GEN1, home: 'owner' },
      { now: NOW, stateDirectory: stateDir, resetLane: fix.resetWithRealClose }
    )
    expect(rolled).toBeNull()
    expect(fix.closedOrHidden).toEqual([GEN2])
    expect(fix.closedOrHidden).not.toContain(GEN1)
    expect(fix.getLaneState().lanes[0]?.currentChatId).toBe(GEN1)

    // G1 remains live and able to accept automation delivery!
    const sessions = runtimeBotAutomationSessions(fix.runtime)
    const delivered = await sessions.sendToBotChat(fix.bot, GEN1, 'Still taking mail')
    expect(delivered.sessionId).toBe(GEN1)
    expect(fix.sentTo).toEqual([GEN1])

    // 2. Indeterminate ProfileStateWriterError on outer resetBotLane: NEITHER G1 nor candidate GEN3 is closed!
    failMode = 'indeterminate'
    fix.closedOrHidden.length = 0
    await expect(
      fix.resetWithRealClose(fix.runtime, fix.bot, 'owner', 'patrol', {
        requireIdle: true,
        requireJournal: true,
        stateDirectory: stateDir
      })
    ).rejects.toThrow('commit unknown')
    expect(fix.closedOrHidden).toEqual([])
  })

  it('[P1-D] refuses unconditional onlyIfGone reset when current session G1 is busy with a temporarily unreadable record', async () => {
    const stateDir = join(root, 'p1-d')
    mkdirSync(stateDir, { recursive: true })
    seedOverBudgetJournal(journalDomainDatabasePath(stateDir), [GEN1])

    let throwOnRead = false
    const fix = await mountRealCloseFixture(stateDir, {
      busy: () => true,
      unreadableRecordFor: (id) => !throwOnRead && id === GEN1,
      throwOnGetRecordFor: (id) => throwOnRead && id === GEN1
    })

    const sessions = runtimeBotAutomationSessions(fix.runtime)
    await expect(sessions.sendToBotChat(fix.bot, GEN1, 'Deliver while unreadable')).rejects.toThrow(
      AutomationRetryableStartError
    )
    await expect(
      fix.resetWithRealClose(fix.runtime, fix.bot, 'owner', 'patrol', { onlyIfGone: true })
    ).rejects.toThrow(AutomationRetryableStartError)

    throwOnRead = true
    await expect(sessions.sendToBotChat(fix.bot, GEN1, 'Deliver while throwing')).rejects.toThrow(
      AutomationRetryableStartError
    )

    expect(fix.closedOrHidden).toEqual([])
    expect(fix.sentTo).toEqual([])
    expect(fix.getLaneState().lanes[0]?.currentChatId).toBe(GEN1)
  })

  it('[P1-E] never delivers to retired G1 when lane lookup throws or when G1 rotates to G2 across ensureStructuredAgentSessionHost', async () => {
    const stateDir = join(root, 'p1-e')
    mkdirSync(stateDir, { recursive: true })
    seedOverBudgetJournal(journalDomainDatabasePath(stateDir), [GEN1, GEN2])

    let throwLaneRead = true
    let sawLaneRead = false
    let rotateOnNextEnsure = false
    const fix = await mountRealCloseFixture(stateDir, {
      onGetBotLanes: () => {
        if (throwLaneRead) {
          throw new Error('transient_lane_store_failure')
        }
        sawLaneRead = true
      },
      onEnsureHost: async () => {
        if (rotateOnNextEnsure && sawLaneRead) {
          rotateOnNextEnsure = false
          const current = fix.getLaneState()
          fix.setLaneState(
            replaceBotLane(current, {
              ...current.lanes[0]!,
              currentChatId: GEN2,
              version: current.lanes[0]!.version + 1,
              updatedAt: NOW
            })
          )
        }
      }
    })

    // Subcase E1: G1 is retired and G2 is current (both open & reachable), while getBotLanes throws -> 0 deliveries to G1!
    fix.setLaneState(
      replaceBotLane(fix.getLaneState(), {
        ...fix.getLaneState().lanes[0]!,
        currentChatId: GEN2,
        version: 2,
        updatedAt: 2
      })
    )
    const sessions = runtimeBotAutomationSessions(fix.runtime)
    await expect(sessions.sendToBotChat(fix.bot, GEN1, 'Must not hit retired G1')).rejects.toThrow(
      AutomationRetryableStartError
    )
    expect(fix.sentTo).toEqual([])

    // Subcase E2: Reset fixture back to G1 current, then rotate G1 -> G2 on the ensureStructuredAgentSessionHost async boundary AFTER G1 was read!
    throwLaneRead = false
    fix.setLaneState({
      lanes: [
        {
          ...fix.getLaneState().lanes[0]!,
          currentChatId: GEN1,
          version: 1,
          updatedAt: 1
        }
      ],
      memberships: [
        { laneId: 'lane-patrol', chatId: GEN1, generation: 1, status: 'current', startedAt: 1 }
      ]
    })
    sawLaneRead = false
    rotateOnNextEnsure = true

    const delivered = await sessions.sendToBotChat(fix.bot, GEN1, 'Route after async rotation')
    expect(delivered.sessionId).toBe(GEN2)
    expect(fix.sentTo).toEqual([GEN2])
    expect(getStructuredAgentSessionHost()).not.toBeNull()
  })
})
