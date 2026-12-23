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
import { BOT_WORK_CHOICE_DEFAULTS } from '#shared/bots/settings/bot-work-choices'
import type { BotLane, BotLaneStore } from '#shared/bots/bot-lanes'
import { folderWorkspaceKey } from '#shared/workspace/identity/workspace-scope'
import { runtimeBotAutomationSessions } from '../bots/runs/bot-automation-sessions'
import type { startBotSession } from '../bots/chats/bot-chat-session'
import { readInboxReply } from '../runtime/orchestration/db/messages/inbox-reply-read'
import { BotItemLinkJoin } from '../bots/items/bot-items-link-join'
import { sendOwedBotItemMailOnce } from '../bots/items/bot-item-owed-mail'
import type { BotItemRecord } from '../bots/items/bot-items-schema'
import { BotItemsStore } from '../bots/items/bot-items-store'
import { botItemViewsFromRows } from '../bots/items/bot-item-views'
import { BotItemWriteRevisions } from '../bots/items/bot-item-write-revisions'
import {
  inspectBotChatLane,
  resolveBotAutomationLaneMailTarget
} from '../bots/bot-lane-automation-target'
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
import { sendBotItemMail } from '../runtime/rpc/methods/bots/items/items-mail'
import { memoryBotItemsRemote } from '../runtime/rpc/methods/orchestration/messaging/bot-recipient.test-fixture'
import SyncDatabase from '../sqlite/sync-database'
import { maybeRollOverBotAutomationChatLane } from './bot-automation-lane-rollover'
import {
  createRolloverTestHost,
  installStandaloneJournalReaderForTests
} from './bot-automation-rollover-host.test-fixture'
import { AutomationRetryableStartError } from './launch/automation-launch'

const GEN1 = testOrcaSessionId('00000000-0000-4000-8000-000000000701')
const GEN2 = testOrcaSessionId('00000000-0000-4000-8000-000000000702')
const GEN3 = testOrcaSessionId('00000000-0000-4000-8000-000000000703')
const GEN4 = testOrcaSessionId('00000000-0000-4000-8000-000000000704')
const NOW = 1_790_000_000_000

type RoutingRuntime = OrcaRuntimeService & { linkStore: () => null }

function seedOverBudgetJournal(filePath: string, sessionIds: readonly string[]): void {
  const db = new SyncDatabase(filePath)
  try {
    db.pragma('journal_mode = WAL')
    migrateJournalDomainSchema(db)
    for (const sessionId of sessionIds) {
      db.prepare(
        `INSERT INTO journal_chat_state(session_id, workspace_id, epoch, last_sequence, highest_fence)
         VALUES (?, 'ws-1', 'ep-1', 1000, 1)`
      ).run(sessionId)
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
                inputTokens: 145_000,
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

function makePatrolAutomation(overrides: Partial<Automation> = {}): Automation {
  return {
    id: 'auto-r3-mail',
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

describe('Item 138 R3 closing gates: pending-replacement mail deferral, guarded G2 rollback, pre-save cleanup boundary, and missing getBotLanes fail-closed', () => {
  let root = ''
  let resetReaderPath: (() => void) | null = null
  const hostDisposers: (() => Promise<void>)[] = []
  const storeDisposers: (() => void)[] = []

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orca-item138-r3-'))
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
    rmSync(root, { recursive: true, force: true })
  })

  async function mountFullMailRolloverFixture(
    stateDir: string,
    config?: {
      backgroundSessionIds?: ReadonlySet<string>
      busySessions?: ReadonlySet<string>
      onAfterSaveBotLane?: (lane: BotLane) => Promise<void> | void
      beforeAdmitClose?: (sessionId: string) => void
      onGetBotLanes?: () => void
    }
  ) {
    const bot = makeTestBot({
      id: 'bot-1',
      name: 'PatrolBot',
      agent: 'antigravity',
      folderWorkspaceId: 'ws-1'
    })
    const items = BotItemsStore.open(':memory:')
    const remote = memoryBotItemsRemote(items)
    const itemWrites = new BotItemWriteRevisions()
    const orchDb = new OrchestrationDb(':memory:')
    storeDisposers.push(() => {
      items.dispose()
      orchDb.close()
    })

    const closedOrHidden: string[] = []
    const woke: string[] = []
    const sentTo: string[] = []
    const mintedQueue = [GEN2, GEN3, GEN4]
    let saveCalls = 0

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
          id: 'lane-patrol',
          botId: bot.id,
          homeOf: 'owner',
          slug: 'patrol',
          name: 'Patrol',
          purpose: 'Patrol lane',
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

    const recordClosed = (id: string) => {
      if (!closedOrHidden.includes(id)) {
        closedOrHidden.push(id)
      }
    }

    const testHost = await createRolloverTestHost({
      stateDir,
      records,
      backgroundSessionIds: config?.backgroundSessionIds,
      visibleSessionIds: () =>
        [GEN1, GEN2, GEN3, GEN4].filter(
          (id) => !closedOrHidden.includes(id) && !(config?.backgroundSessionIds?.has(id) ?? false)
        ),
      isRetiredTab: (id) => closedOrHidden.includes(id),
      isVisibleTab: (id) =>
        !closedOrHidden.includes(id) && !(config?.backgroundSessionIds?.has(id) ?? false),
      isBusy: (id) => config?.busySessions?.has(id) === true,
      beforeAdmitClose: config?.beforeAdmitClose,
      onCloseRecorded: (id) => recordClosed(id),
      onTabHidden: (id) => recordClosed(id),
      onSend: (id) => {
        sentTo.push(id)
      }
    })
    hostDisposers.push(testHost.dispose)

    const startSession: typeof startBotSession = async () => mintedQueue.shift() ?? GEN4
    const resetWithRealClose: typeof resetBotLane = (rt, targetBot, homeOf, laneSlug, opts) =>
      resetBotLane(rt, targetBot, homeOf, laneSlug, {
        ...opts,
        startSession
      })

    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: controlled runtime seam wiring real BotItemsStore, OrchestrationDb, lane persistence, and real close path.
    const runtime = {
      bots: {
        assertEnabled: () => undefined,
        enabled: () => true,
        list: () => [bot],
        workChoices: () => BOT_WORK_CHOICE_DEFAULTS
      },
      lookAround: { botOfLook: () => null, botOfTidyUp: () => null },
      listAutomationRuns: () => [],
      ensureStructuredAgentSessionHost: async () => testHost.host,
      getExistingOrchestrationDb: () => orchDb,
      getOrchestrationDb: () => orchDb,
      linkStore: () => null,
      notifyMessageArrived: (to: string) => {
        woke.push(to)
      },
      requireStore: () => ({
        getBotLanes: () => {
          config?.onGetBotLanes?.()
          return laneState
        },
        saveBotLane: async (lane: BotLane, expectedVersion: number | null) => {
          saveCalls += 1
          const current = laneState.lanes.find((l) => l.id === lane.id)
          if (expectedVersion !== null && current && current.version !== expectedVersion) {
            throw new Error('lane_version_conflict')
          }
          laneState = replaceBotLane(laneState, lane)
          await config?.onAfterSaveBotLane?.(lane)
        }
      }),
      botItems: {
        store: () => remote,
        openedStore: () => remote,
        itemWrites,
        chatRootOf: (id: string) => id,
        chatSource: () => ({ kind: 'chat' as const, title: 'Patrol' }),
        owningChat: () => ({ kind: 'chat' as const, id: GEN1, title: 'Patrol', gone: false }),
        changed: () => undefined,
        views: async (itemRecords: BotItemRecord[]) =>
          botItemViewsFromRows(
            {
              join,
              bots: () => [bot],
              owningChat: () => ({ kind: 'chat', id: GEN1, title: 'Patrol' }),
              lane: (id) => laneState.lanes.find((lane) => lane.id === id) ?? null
            },
            itemRecords,
            items.viewRows(
              itemRecords.map((row) => row.uid),
              true
            ),
            false
          ),
        get join(): BotItemLinkJoin {
          return join
        }
      },
      parts: {
        chats: {
          chatTabPeople: () => ['owner'],
          chatTabPersonOf: () => 'owner',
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
      showManagedTerminalWorkspace: async () => null,
      closeChatTabs: async () => ({ hostList: true }),
      captureStructuredAgentSessionPresentation: () => ({ raw: null, saved: [] }),
      currentLocalStructuredSessionPresentation: () => null,
      retireStructuredAgentSessionTabFromSnapshot: () => undefined,
      removeCapturedStructuredSessionSavedTabs: () => undefined,
      notifyBotsChanged: () => undefined
    } as unknown as RoutingRuntime

    const join = new BotItemLinkJoin(
      runtime as unknown as ConstructorParameters<typeof BotItemLinkJoin>[0],
      () => ({ pr: {}, issue: {} }),
      () => []
    )

    const drainOutbox = () =>
      sendOwedBotItemMailOnce(
        remote,
        (mail) => sendBotItemMail(runtime, mail),
        (err) => {
          throw err
        }
      )

    return {
      bot,
      items,
      itemWrites,
      orchDb,
      runtime,
      testHost,
      resetWithRealClose,
      drainOutbox,
      closedOrHidden,
      woke,
      sentTo,
      getSaveCalls: () => saveCalls,
      getLaneState: () => laneState,
      setLaneState: (next: BotLaneStore) => {
        laneState = next
      }
    }
  }

  it('[P1-1 Probe 1] defers ownerComment outbox delivery while lane replacement is pending (both visible and background G2), delivers to the 1 reachable recipient G1 on rollback, and rolls over once debt clears', async () => {
    for (const backgroundG2 of [false, true] as const) {
      const stateDir = join(root, `p1-1-probe1-${backgroundG2 ? 'bg' : 'vis'}`)
      mkdirSync(stateDir, { recursive: true })
      seedOverBudgetJournal(journalDomainDatabasePath(stateDir), [GEN1])

      const publishedGate = Promise.withResolvers<void>()
      const allowCloseGate = Promise.withResolvers<void>()
      let interceptedPublish = false

      const fix = await mountFullMailRolloverFixture(stateDir, {
        backgroundSessionIds: backgroundG2 ? new Set([GEN2]) : undefined,
        onAfterSaveBotLane: async (saved) => {
          if (!interceptedPublish && saved.currentChatId === GEN2) {
            interceptedPublish = true
            publishedGate.resolve()
            await allowCloseGate.promise
          }
        }
      })

      const planned = fix.items.add(
        {
          ownerBotId: fix.bot.id,
          chatId: GEN1,
          laneId: 'lane-patrol',
          source: { kind: 'chat', title: 'Patrol' },
          title: 'Planned inspection',
          status: 'planned',
          links: []
        },
        { kind: 'bot', botId: fix.bot.id, chatId: GEN1 },
        NOW
      )

      const rolloverPromise = maybeRollOverBotAutomationChatLane(
        fix.runtime,
        fix.bot,
        makePatrolAutomation({ maxReuseContextTokens: 80_000 }),
        { trigger: 'scheduled' },
        { chosenChat: GEN1, home: 'owner' },
        { now: NOW, stateDirectory: stateDir, resetLane: fix.resetWithRealClose }
      )

      // Wait until G2 is published in laneState, right before G1's admitClose runs!
      await publishedGate.promise
      expect(fix.getLaneState().lanes[0]?.currentChatId).toBe(GEN2)

      // Owner comments on the planned item and drains outbox while replacement is still pending:
      fix.items.ownerComment(
        planned.uid,
        'Owner comment while G2 replacement is uncommitted.',
        { kind: 'owner' },
        [],
        NOW + 50
      )
      expect(fix.items.owedMail(0).mails).toHaveLength(1)
      await fix.drainOutbox()

      // Must defer: 0 messages inserted to G2, 0 wakes, outbox retains pending event!
      expect(readInboxReply(fix.orchDb, { limit: 10 }).messages).toEqual([])
      expect(fix.woke).toEqual([])
      expect(fix.items.owedMail(0).mails).toHaveLength(1)

      // G1 receives a working item before G1's admitClose runs -> G1 refuses close and rolls back!
      const blocker = fix.items.add(
        {
          ownerBotId: fix.bot.id,
          chatId: GEN1,
          laneId: 'lane-patrol',
          source: { kind: 'chat', title: 'Patrol' },
          title: 'Late active work on G1',
          status: 'working',
          links: []
        },
        { kind: 'bot', botId: fix.bot.id, chatId: GEN1 },
        NOW + 60
      )
      fix.itemWrites.bump()
      allowCloseGate.resolve()

      const rolled = await rolloverPromise
      expect(rolled).toBeNull()
      expect(fix.getLaneState().lanes[0]?.currentChatId).toBe(GEN1)
      expect(fix.closedOrHidden).toEqual([GEN2])
      expect(fix.testHost.unconditionalCloseCalls).toEqual([])

      // Drain outbox now that replacement settled back to G1: exactly 1 reachable recipient (G1)!
      await fix.drainOutbox()
      expect(fix.items.owedMail(0).mails).toEqual([])
      const inbox = readInboxReply(fix.orchDb, { limit: 10 }).messages
      expect(inbox).toHaveLength(1)
      expect(inbox[0]?.to_handle).toBe(`orca_session_id:${GEN1}`)
      expect(fix.woke).toEqual([`orca_session_id:${GEN1}`])
      expect(fix.closedOrHidden).not.toContain(GEN1)

      // While G1 still has unread mail / working item, rollover stays deferred; once both settle, rollover succeeds!
      fix.items.ownerStatus({ uids: [blocker.uid], to: 'done' }, { kind: 'owner' }, NOW + 100)
      fix.orchDb.db.prepare('UPDATE messages SET read = 1 WHERE id = ?').run(inbox[0]!.id)

      const rolledAfterDebtCleared = await maybeRollOverBotAutomationChatLane(
        fix.runtime,
        fix.bot,
        makePatrolAutomation({ maxReuseContextTokens: 80_000 }),
        { trigger: 'scheduled' },
        { chosenChat: GEN1, home: 'owner' },
        { now: NOW + 200, stateDirectory: stateDir, resetLane: fix.resetWithRealClose }
      )
      expect(rolledAfterDebtCleared?.chatId).toBe(GEN3)
      expect(fix.getLaneState().lanes[0]?.currentChatId).toBe(GEN3)
      expect(fix.closedOrHidden).toContain(GEN1)
    }
  })

  it('[P1-1 Probes 2 & 3] never issues unconditional close against busy or unread-mail-holding G2 on rollback, keeps G2 serviceable, and rolls over once current G1 debt clears', async () => {
    // Probe 2: G2 becomes busy (`publishedWork` / `currentWork` working) while G1 also refuses admitClose.
    const stateDirBusy = join(root, 'p1-1-probe2-busy-g2')
    mkdirSync(stateDirBusy, { recursive: true })
    seedOverBudgetJournal(journalDomainDatabasePath(stateDirBusy), [GEN1])

    const busySessions = new Set<string>()
    let injectedBusy = false
    const fixBusy = await mountFullMailRolloverFixture(stateDirBusy, {
      busySessions,
      beforeAdmitClose: (closingId) => {
        if (closingId === GEN1 && !injectedBusy) {
          injectedBusy = true
          busySessions.add(GEN2)
          fixBusy.items.add(
            {
              ownerBotId: fixBusy.bot.id,
              chatId: GEN1,
              laneId: 'lane-patrol',
              source: { kind: 'chat', title: 'Patrol' },
              title: 'G1 late work',
              status: 'working',
              links: []
            },
            { kind: 'bot', botId: fixBusy.bot.id, chatId: GEN1 },
            NOW + 10
          )
          fixBusy.itemWrites.bump()
        }
      }
    })

    const rolledBusy = await maybeRollOverBotAutomationChatLane(
      fixBusy.runtime,
      fixBusy.bot,
      makePatrolAutomation({ maxReuseContextTokens: 80_000 }),
      { trigger: 'scheduled' },
      { chosenChat: GEN1, home: 'owner' },
      { now: NOW, stateDirectory: stateDirBusy, resetLane: fixBusy.resetWithRealClose }
    )
    expect(rolledBusy).toBeNull()
    expect(fixBusy.getLaneState().lanes[0]?.currentChatId).toBe(GEN1)
    // ZERO unconditional closes; busy GEN2 is NOT force-closed or hidden, and idle-release recovery was scheduled!
    expect(fixBusy.testHost.unconditionalCloseCalls).toEqual([])
    expect(fixBusy.closedOrHidden).toEqual([])
    expect(fixBusy.testHost.releaseIdleCalls).toContain(GEN2)

    // Probe 3: G2 is idle at pre-check, receives direct unread mail right at G2's own serialized admitClose -> G2 is preserved!
    const stateDirMail = join(root, 'p1-1-probe3-unread-g2')
    mkdirSync(stateDirMail, { recursive: true })
    seedOverBudgetJournal(journalDomainDatabasePath(stateDirMail), [GEN1])

    let g1BlockerUid = ''
    let injectedG2Mail = false
    const fixMail = await mountFullMailRolloverFixture(stateDirMail, {
      beforeAdmitClose: (closingId) => {
        if (closingId === GEN1 && !g1BlockerUid) {
          g1BlockerUid = fixMail.items.add(
            {
              ownerBotId: fixMail.bot.id,
              chatId: GEN1,
              laneId: 'lane-patrol',
              source: { kind: 'chat', title: 'Patrol' },
              title: 'G1 blocker',
              status: 'working',
              links: []
            },
            { kind: 'bot', botId: fixMail.bot.id, chatId: GEN1 },
            NOW + 20
          ).uid
          fixMail.itemWrites.bump()
        }
        if (closingId === GEN2 && !injectedG2Mail) {
          injectedG2Mail = true
          fixMail.orchDb.messages.insertMessage({
            id: 'msg_direct_to_g2',
            from: 'bot-item-mail',
            to: `orca_session_id:${GEN2}`,
            type: 'status',
            subject: 'Late direct message to G2',
            body: 'Must keep G2 reachable until read'
          })
        }
      }
    })

    const rolledMail = await maybeRollOverBotAutomationChatLane(
      fixMail.runtime,
      fixMail.bot,
      makePatrolAutomation({ maxReuseContextTokens: 80_000 }),
      { trigger: 'scheduled' },
      { chosenChat: GEN1, home: 'owner' },
      { now: NOW, stateDirectory: stateDirMail, resetLane: fixMail.resetWithRealClose }
    )
    expect(rolledMail).toBeNull()
    expect(injectedG2Mail).toBe(true)
    expect(fixMail.testHost.unconditionalCloseCalls).toEqual([])
    expect(fixMail.closedOrHidden).toEqual([])

    // Retired G2 keeps its unread mail and is not force-closed, but its debt no longer blocks replacing current G1.
    fixMail.items.ownerStatus({ uids: [g1BlockerUid], to: 'done' }, { kind: 'owner' }, NOW + 30)
    const rolledWhileG2Unread = await maybeRollOverBotAutomationChatLane(
      fixMail.runtime,
      fixMail.bot,
      makePatrolAutomation({ maxReuseContextTokens: 80_000 }),
      { trigger: 'scheduled' },
      { chosenChat: GEN1, home: 'owner' },
      { now: NOW + 40, stateDirectory: stateDirMail, resetLane: fixMail.resetWithRealClose }
    )
    expect(rolledWhileG2Unread?.chatId).toBe(GEN3)
    expect(fixMail.getLaneState().lanes[0]?.currentChatId).toBe(GEN3)
    expect(fixMail.closedOrHidden).not.toContain(GEN2)
    expect(fixMail.testHost.unconditionalCloseCalls).toEqual([])
  })

  it('[P2-1] cleans up unowned candidate G2 immediately when a read fails after G2 creation and before saveBotLane, recording cleanup deferrals', async () => {
    const stateDir = join(root, 'p2-1-pre-save-read-error')
    mkdirSync(stateDir, { recursive: true })
    seedOverBudgetJournal(journalDomainDatabasePath(stateDir), [GEN1])

    const busySessions = new Set<string>()
    let throwNextLaneRead = false
    const fix = await mountFullMailRolloverFixture(stateDir, {
      busySessions,
      onGetBotLanes: () => {
        if (throwNextLaneRead) {
          throwNextLaneRead = false
          throw new Error('transient_post_create_lane_read_error')
        }
      }
    })

    // 1. Throw on the post-create `requireBotLane` read for idle candidate GEN2 -> saveBotLane 0 calls, GEN2 cleaned up!
    const customStartIdle: typeof startBotSession = async () => {
      throwNextLaneRead = true
      return GEN2
    }
    await expect(
      resetBotLane(fix.runtime, fix.bot, 'owner', 'patrol', {
        requireIdle: true,
        requireJournal: true,
        stateDirectory: stateDir,
        startSession: customStartIdle
      })
    ).rejects.toThrow('transient_post_create_lane_read_error')

    expect(fix.getSaveCalls()).toBe(0)
    expect(fix.getLaneState().lanes[0]?.currentChatId).toBe(GEN1)
    expect(fix.closedOrHidden).toEqual([GEN2])
    expect(fix.testHost.unconditionalCloseCalls).toEqual([])

    // 2. If candidate GEN3 cannot be closed during pre-save cleanup, failure is logged and recovery scheduled!
    busySessions.add(GEN3)
    const customStartBusyCandidate: typeof startBotSession = async () => {
      throwNextLaneRead = true
      return GEN3
    }
    await expect(
      resetBotLane(fix.runtime, fix.bot, 'owner', 'patrol', {
        requireIdle: true,
        requireJournal: true,
        stateDirectory: stateDir,
        startSession: customStartBusyCandidate
      })
    ).rejects.toThrow('transient_post_create_lane_read_error')

    expect(fix.getSaveCalls()).toBe(0)
    expect(fix.closedOrHidden).not.toContain(GEN3)
    expect(fix.testHost.warnings.some((w) => w.meta?.scope === 'bot-lane-candidate-cleanup')).toBe(
      true
    )
    expect(fix.testHost.releaseIdleCalls).toContain(GEN3)

    // The database lookup can also fail while preparing the commit arguments.
    let failRead = false
    const readDb = fix.runtime.getOrchestrationDb
    fix.runtime.getOrchestrationDb = () => {
      if (failRead) {
        failRead = false
        throw new Error('transient_orchestration_read_error')
      }
      return readDb()
    }
    let created = false
    await expect(
      resetBotLane(fix.runtime, fix.bot, 'owner', 'patrol', {
        stateDirectory: stateDir,
        startSession: async () => {
          created = true
          return GEN4
        },
        shouldProceed: () => {
          failRead = created
          return true
        }
      })
    ).rejects.toThrow('transient_orchestration_read_error')
    expect(fix.getSaveCalls()).toBe(0)
    expect(fix.closedOrHidden).toEqual([GEN2, GEN4])
    expect(fix.testHost.unconditionalCloseCalls).toEqual([])
  })

  it('[P2-2] fails closed with retryable lookup-failed when optional getBotLanes is absent instead of falling back to retired G1', async () => {
    const stateDir = join(root, 'p2-2-missing-get-bot-lanes')
    mkdirSync(stateDir, { recursive: true })
    seedOverBudgetJournal(journalDomainDatabasePath(stateDir), [GEN1, GEN2])

    const fix = await mountFullMailRolloverFixture(stateDir)
    // G1 is retired, G2 is current, both open and reachable in the host store.
    fix.setLaneState(
      replaceBotLane(fix.getLaneState(), {
        ...fix.getLaneState().lanes[0]!,
        currentChatId: GEN2,
        version: 2,
        updatedAt: NOW
      })
    )

    // Strip optional `getBotLanes` from `requireStore()`.
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: tests runtime store contract where optional getBotLanes is omitted.
    const runtimeWithoutGetBotLanes = {
      ...fix.runtime,
      requireStore: () => ({})
    } as unknown as OrcaRuntimeService

    expect(inspectBotChatLane(runtimeWithoutGetBotLanes, fix.bot, GEN1)).toEqual({
      kind: 'lookup-failed'
    })
    expect(
      inspectBotChatLane(runtimeWithoutGetBotLanes, fix.bot, 'bot-group-member-room-1')
    ).toEqual({
      kind: 'not-a-lane'
    })

    await expect(
      resolveBotAutomationLaneMailTarget(runtimeWithoutGetBotLanes, fix.bot, GEN1)
    ).rejects.toThrow(AutomationRetryableStartError)

    const sessions = runtimeBotAutomationSessions(runtimeWithoutGetBotLanes)
    await expect(
      sessions.sendToBotChat(fix.bot, GEN1, 'Must never hit retired GEN1')
    ).rejects.toThrow(AutomationRetryableStartError)
    expect(fix.sentTo).toEqual([])
  })
})
