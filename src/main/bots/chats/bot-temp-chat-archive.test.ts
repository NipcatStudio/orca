import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Automation } from '#shared/automations/automation-definition'
import { agentSessionConversationView } from '#shared/agent-session/lifecycle/leases/agent-session-conversation-view'
import {
  formatOrcaSessionAddress,
  type OrcaSessionId
} from '#shared/agent-session/identity/orca-session-address'
import { testOrcaSessionId } from '#shared/agent-session/identity/orca-session-address-test-fixture'
import { BOT_WORK_CHOICE_DEFAULTS } from '#shared/bots/settings/bot-work-choices'
import type { BotChatArchive, BotChatArchiveApplyOptions } from '#shared/bots/bot-lanes'
import { activeBotChatArchives, botChatArchiveActive } from '#shared/bots/bot-temp-chat-archive'
import { setStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { StructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-host'
import { agentSessionRecordFixture } from '../../native-chat/testing/agent-session-record-test-fixture'
import {
  createQueuedMessageTestRig,
  type QueuedMessageTestRig
} from '../../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'
import { HOST_TEST_NOW } from '../../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import { eventually } from '../../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig-provider.test-fixture'
import { readAgentSessionRecordStore } from '../../runtime/orchestration/addressing/session-lineage/structured-session-lineage'
import { sessionTabPlaceCheck } from '../../runtime/orchestration/mailbox/routing/structured-session-mail-address'
import { OrchestrationDb } from '../../runtime/orchestration/db/orchestration-db'
import { withCatalogReads } from '../../runtime/construction/test-context/catalog-reads-fixture'
import { BotItemWriteRevisions } from '../items/bot-item-write-revisions'
import { BotItemsStore } from '../items/bot-items-store'
import { closeFinishedBotChat } from './bot-finished-chat-close'
import {
  createBotTempChatArchiveScheduler,
  reconcileBotTempChatArchives,
  restoreBotTempChat,
  whenBotTempChatArchiveSchedulerIdle
} from './bot-temp-chat-archive'
import {
  addDoneItem,
  addOpenItem,
  asRuntime,
  asStub,
  asyncItemsRemote,
  attachChat,
  BOT_ACTOR,
  botLoc,
  HOME,
  HOME_FOLDER_ID,
  makeAuto,
  makeBot,
  TASK_CHAT,
  testChatId
} from './bot-finished-chat-close.test-fixture'
import { botTurnEnded } from '../turns/bot-turn-ended'

describe('reconcileBotTempChatArchives', () => {
  let rig: QueuedMessageTestRig | undefined
  let db: OrchestrationDb | undefined
  let itemsStore: BotItemsStore | undefined
  let tmpDir: string | undefined

  afterEach(async () => {
    vi.restoreAllMocks()
    setStructuredAgentSessionHost(null)
    await rig?.dispose()
    db?.close()
    itemsStore?.dispose()
    void (tmpDir && rmSync(tmpDir, { recursive: true, force: true }))
    rig = db = itemsStore = tmpDir = undefined
  })

  async function setup(
    sessionId: OrcaSessionId = TASK_CHAT,
    hostDeps?: NonNullable<Parameters<typeof createQueuedMessageTestRig>[0]>['hostDeps']
  ) {
    tmpDir = mkdtempSync(join(tmpdir(), 'orca-temp-chat-archive-'))
    vi.spyOn(Date, 'now').mockImplementation(() => HOST_TEST_NOW)
    const d = (db = new OrchestrationDb(join(tmpDir, 'orchestration.db')))
    const store = (itemsStore = BotItemsStore.open(join(tmpDir, 'bot-items.sqlite')))
    const r = (rig = await createQueuedMessageTestRig({
      sessionId,
      location: botLoc(),
      restartable: true,
      ...(hostDeps ? { hostDeps } : {})
    }))
    setStructuredAgentSessionHost(r.host)
    await eventually(() =>
      expect(r.host.collaboratorsForTests().sessions.get(sessionId)?.child?.phase).toBe('ready')
    )
    await r.host.tabs.setSessionTabVisibility(sessionId, true)
    expect(await attachChat(r.host, HOME, 'thread-home')).toMatchObject({ ok: true })
    await r.host.tabs.setSessionTabVisibility(HOME, true)
    const bot = makeBot(HOME)
    const automations: Automation[] = []
    const automationRuns = new Map<string, { chatSessionId: string | null }[]>()
    const itemWrites = new BotItemWriteRevisions()
    let archives: BotChatArchive[] = []
    let lanes: { currentChatId: string | null }[] = []
    let linkedSessions = new Set<string>()
    const bg = {
      bots: [bot],
      folders: [{ id: HOME_FOLDER_ID, folderPath: join(tmpDir, 'archive-bot') }]
    }
    const profile = {
      getFolderWorkspaces: () => bg.folders,
      getBots: () => bg.bots,
      getBotsIncludingPending: () => bg.bots,
      getBotLanes: () => ({
        lanes: lanes.map((lane, index) => ({
          id: `lane-${index}`,
          botId: bot.id,
          homeOf: 'owner' as const,
          slug: `lane-${index}`,
          name: `Lane ${index}`,
          purpose: 'Lane',
          charterRevision: 1,
          currentChatId: lane.currentChatId,
          state: 'active' as const,
          sortOrder: index,
          version: 1,
          createdAt: 1,
          updatedAt: 1
        })),
        memberships: [],
        ...(archives.length > 0 ? { archivedChats: archives } : {})
      }),
      applyBotChatArchives: async (
        updates: {
          botId: string
          chatId: string
          archive: BotChatArchive | null
        }[],
        options?: BotChatArchiveApplyOptions
      ) => {
        const accepted = options?.accept ? updates.filter(options.accept) : updates
        const byKey = new Map(archives.map((entry) => [`${entry.botId}:${entry.chatId}`, entry]))
        for (const update of accepted) {
          const key = `${update.botId}:${update.chatId}`
          if (update.archive === null) {
            byKey.delete(key)
          } else {
            byKey.set(key, update.archive)
          }
        }
        archives = [...byKey.values()]
      }
    }
    const runtime = asRuntime({
      parts: {
        chats: {
          chatTabPeople: () => ['owner'] as const,
          chatTabPersonOf: () => 'owner' as const,
          teammateChatTabSessionIds: () => new Set<string>(),
          captureStructuredAgentSessionPresentation: () => ({ raw: null, saved: [] }),
          currentLocalStructuredSessionPresentation: () => null,
          retireStructuredAgentSessionTabFromSnapshot: vi.fn(),
          removeCapturedStructuredSessionSavedTabs: vi.fn(),
          publishStructuredAgentSessionTab: async ({ sessionId: sid }: { sessionId: string }) => {
            await r.host.tabs.setSessionTabVisibility(sid, true)
          },
          focusLaunchedChatInHostWindow: vi.fn()
        },
        tabClose: { closeChatTabs: async () => ({ hostList: true }) },
        chatHost: {
          ensureStructuredAgentSessionHost: async () => {}
        },
        bots: {
          records: {
            list: () => bg.bots,
            assertEnabled: () => {},
            workChoices: () => BOT_WORK_CHOICE_DEFAULTS
          },
          getExternalConversationSeam: () => ({
            linkForSession: (id: string) => (linkedSessions.has(id) ? { sessionId: id } : undefined)
          }),
          lookAround: {
            botOfLook: () => null,
            botOfTidyUp: () => null,
            get: () => ({ runs: [], suggestions: [], dismissals: [], tidyUp: { runs: [] } })
          },
          botItems: {
            itemWrites,
            existingStore: async () => asyncItemsRemote(store)
          },
          notifyBotsChanged: vi.fn()
        },
        host: {
          requireStore: () => asStub(withCatalogReads(profile))
        },
        orchestration: {
          getExistingOrchestrationDb: () => d,
          getOrchestrationDb: () => d
        },
        commands: {
          automations: {
            list: () => automations,
            listRunsByAutomation: (ids: readonly string[]) =>
              new Map(ids.map((id) => [id, automationRuns.get(id) ?? []]))
          }
        }
      }
    })
    await r.host.tabs.setSessionTabVisibility(sessionId, false, undefined, { background: true })
    return {
      rig: r,
      db: d,
      store,
      bot,
      runtime,
      automations,
      automationRuns,
      itemWrites,
      profile,
      getArchives: () => archives,
      setLinked: (ids: string[]) => {
        linkedSessions = new Set(ids)
      },
      setLanes: (next: { currentChatId: string | null }[]) => {
        lanes = next
      }
    }
  }

  it('archives temp chats only after all linked items close, is idempotent, and restores reversibly', async () => {
    const { store, bot, runtime, getArchives, setLanes, profile } = await setup()
    const doneAt = HOST_TEST_NOW
    const done = addDoneItem(store, bot.id, TASK_CHAT, 'Completed work', doneAt)
    const openUid = addOpenItem(store, bot.id, TASK_CHAT, 'Partial work')
    const itemCountBefore = 2
    const historyBefore = readAgentSessionRecordStore()!.listRecords().length

    // A permanent lane chat never archives.
    setLanes([{ currentChatId: TASK_CHAT }])
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [],
      restored: []
    })
    expect(activeBotChatArchives(profile.getBotLanes(), bot.id)).toEqual([])
    setLanes([])

    // Partial completion blocks archival.
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [],
      restored: []
    })
    expect(activeBotChatArchives(profile.getBotLanes(), bot.id)).toEqual([])

    store.close(openUid, 'canceled', 'Dropped', BOT_ACTOR, undefined, doneAt)
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [TASK_CHAT],
      restored: []
    })
    const first = getArchives()
    expect(first).toHaveLength(1)
    expect(first[0]).toMatchObject({ botId: bot.id, chatId: TASK_CHAT })
    expect(botChatArchiveActive(first[0])).toBe(true)
    expect(store.get(done)?.status).toBe('done')
    expect(
      store.list({
        botId: bot.id,
        statuses: ['planned', 'working', 'waiting', 'needs_you', 'done', 'canceled'],
        limit: 100
      }).items
    ).toHaveLength(itemCountBefore)
    expect(readAgentSessionRecordStore()!.listRecords()).toHaveLength(historyBefore)
    expect(readAgentSessionRecordStore()!.getRecord(TASK_CHAT)).not.toBeNull()

    // Running the pass again changes nothing.
    const archivedAt = first[0]!.archivedAt
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [],
      restored: []
    })
    expect(getArchives()).toEqual([{ ...first[0], archivedAt }])

    // Restore keeps history and prevents immediate re-archiving.
    expect(await restoreBotTempChat(runtime, bot, TASK_CHAT)).toEqual({
      chatId: TASK_CHAT,
      restored: true
    })
    expect(activeBotChatArchives(profile.getBotLanes(), bot.id)).toEqual([])
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [],
      restored: []
    })
    expect(activeBotChatArchives(profile.getBotLanes(), bot.id)).toEqual([])

    // A newer closed item archives it again; reopening that item restores the archived chat.
    const laterClosed = HOST_TEST_NOW + 5_000
    const newer = addDoneItem(store, bot.id, TASK_CHAT, 'Newer work', laterClosed)
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [TASK_CHAT],
      restored: []
    })
    expect(activeBotChatArchives(profile.getBotLanes(), bot.id)).toHaveLength(1)
    store.set(newer, { status: 'working' }, BOT_ACTOR, HOST_TEST_NOW + 6_000)
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [],
      restored: [TASK_CHAT]
    })
    expect(activeBotChatArchives(profile.getBotLanes(), bot.id)).toEqual([])
    store.close(newer, 'done', 'Shipped again', BOT_ACTOR, undefined, HOST_TEST_NOW + 9_000)
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [TASK_CHAT],
      restored: []
    })
  })

  it('never archives while live work, a wait, or an unanswered obligation is present', async () => {
    const { rig: r, db: d, store, bot, runtime, automations, getArchives, profile } = await setup()
    addDoneItem(store, bot.id, TASK_CHAT, 'Completed work', Date.now() + 10_000)

    const unsubscribe = await r.host.subscribe({
      id: 'archive-sub',
      sessionId: TASK_CHAT,
      emit: () => {}
    })
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [],
      restored: []
    })
    unsubscribe()

    automations.push(makeAuto('auto-chat', bot.id, TASK_CHAT, true))
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [],
      restored: []
    })
    automations[0] = makeAuto('auto-chat', bot.id, TASK_CHAT, false)

    const run = d.runs.createRun({
      objective: 'worker',
      coordinatorHandle: null,
      coordinatorPaneKey: null,
      coordinatorOrcaSessionId: TASK_CHAT
    })
    const task = d.tasks.createTask({ runId: run.id, spec: 'still working' })
    d.dispatches.createDispatchContext({
      taskId: task.id,
      assigneeHandle: 'term_w1',
      creator: { kind: 'system' },
      maxDepth: 5
    })
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [],
      restored: []
    })
    d.db.prepare("UPDATE dispatch_contexts SET status = 'completed' WHERE run_id = ?").run(run.id)
    d.db.prepare("UPDATE tasks SET status = 'completed' WHERE run_id = ?").run(run.id)

    const address = formatOrcaSessionAddress(TASK_CHAT)
    d.messages.insertMessage({
      id: 'archive-unread',
      from: 'owner',
      to: address,
      type: 'status',
      priority: 'normal',
      subject: 'Owner update',
      body: 'Please answer'
    })
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [],
      restored: []
    })
    expect(getArchives()).toEqual([])
    expect(activeBotChatArchives(profile.getBotLanes(), bot.id)).toEqual([])
    d.db.prepare("UPDATE messages SET read = 1 WHERE id = 'archive-unread'").run()

    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [TASK_CHAT],
      restored: []
    })
  })

  it('never archives a thread-linked temp chat when its item closes', async () => {
    const { rig: r, store, bot, runtime, getArchives, profile, setLinked } = await setup()
    setLinked([TASK_CHAT])
    addDoneItem(store, bot.id, TASK_CHAT, 'Thread work', HOST_TEST_NOW)

    expect(await closeFinishedBotChat(runtime, bot.id, TASK_CHAT, 'task')).toBe(false)
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [],
      restored: []
    })
    expect(getArchives()).toEqual([])
    expect(activeBotChatArchives(profile.getBotLanes(), bot.id)).toEqual([])
    expect(r.host.hasSession(TASK_CHAT)).toBe(true)

    setLinked([])
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [TASK_CHAT],
      restored: []
    })
  })

  it('keeps an archived chat and its open tab usable until restored or reused', async () => {
    const { rig: r, store, bot, runtime, getArchives, profile } = await setup()
    addDoneItem(store, bot.id, TASK_CHAT, 'Done work', HOST_TEST_NOW)
    const reader = readAgentSessionRecordStore()!

    await r.host.tabs.setSessionTabVisibility(TASK_CHAT, true)
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [],
      restored: []
    })
    expect(getArchives()).toEqual([])

    await r.host.tabs.setSessionTabVisibility(TASK_CHAT, false, undefined, { background: true })
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [TASK_CHAT],
      restored: []
    })
    await r.host.tabs.setSessionTabVisibility(TASK_CHAT, true)
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [],
      restored: []
    })
    expect(getArchives()).toHaveLength(1)
    expect(r.host.hasSession(TASK_CHAT)).toBe(true)
    expect(sessionTabPlaceCheck(reader)(TASK_CHAT)).toBe('tab')

    expect(await restoreBotTempChat(runtime, bot, TASK_CHAT)).toEqual({
      chatId: TASK_CHAT,
      restored: true
    })
    expect(activeBotChatArchives(profile.getBotLanes(), bot.id)).toEqual([])
  })

  it('follows automation-linked item history without touching other chats', async () => {
    const { rig: r, store, bot, runtime, automations, automationRuns, profile } = await setup()
    const automation = asStub<Automation>({
      ...makeAuto('auto-history', bot.id, HOME, false),
      bot: { botId: bot.id, runsIn: 'new', resultsTo: 'chat' }
    })
    automations.push(automation)
    automationRuns.set(automation.id, [{ chatSessionId: TASK_CHAT }])
    const item = store.add(
      {
        ownerBotId: bot.id,
        chatId: HOME,
        status: 'working',
        source: { kind: 'automation', title: 'Automation item' },
        title: 'Automation history',
        links: []
      },
      { kind: 'bot', botId: bot.id, chatId: HOME }
    ).uid
    store.link(item, [{ kind: 'automation', ref: automation.id }], BOT_ACTOR)
    store.close(
      item,
      'done',
      'Finished',
      { kind: 'bot', botId: bot.id, chatId: HOME },
      undefined,
      HOST_TEST_NOW
    )

    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [TASK_CHAT],
      restored: []
    })
    expect(activeBotChatArchives(profile.getBotLanes(), bot.id)).toEqual([
      { chatId: TASK_CHAT, archivedAt: expect.any(Number) }
    ])
    expect(await reconcileBotTempChatArchives(runtime)).toEqual({
      archived: [],
      restored: []
    })
    expect(store.get(item)?.status).toBe('done')
    expect(r.host.hasSession(TASK_CHAT)).toBe(true)
  })

  it('archives existing closed temp chats during the lazy cleanup pass', async () => {
    const { rig: r, store, bot, runtime, getArchives, profile } = await setup()
    addDoneItem(store, bot.id, TASK_CHAT, 'Closed task', Date.now() + 10_000)
    expect(await closeFinishedBotChat(runtime, bot.id, TASK_CHAT, 'task')).toBe(true)
    expect(r.host.hasSession(TASK_CHAT)).toBe(false)
    expect(getArchives()).toEqual([])

    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [TASK_CHAT],
      restored: []
    })
    expect(activeBotChatArchives(profile.getBotLanes(), bot.id)).toEqual([
      { chatId: TASK_CHAT, archivedAt: expect.any(Number) }
    ])
    expect(readAgentSessionRecordStore()!.getRecord(TASK_CHAT)).not.toBeNull()
    expect(
      store.list({
        botId: bot.id,
        statuses: ['planned', 'working', 'waiting', 'needs_you', 'done', 'canceled'],
        limit: 100
      }).items
    ).toHaveLength(1)
  })
  it('continues past a capped scan without changes and reads only indexed ids, not the full record list', async () => {
    const ids = Array.from({ length: 105 }, (_, index) =>
      testOrcaSessionId(`10000000-0000-4000-8000-${(index + 1).toString(16).padStart(12, '0')}`)
    )
    const workspaceKey = botLoc().workspaceId
    const records = new Map<string, ReturnType<typeof agentSessionConversationView>>(
      ids.map((sessionId) => [
        sessionId,
        agentSessionConversationView(agentSessionRecordFixture({ sessionId, location: botLoc() }))
      ])
    )
    const batches: string[][] = []
    const bot = makeBot(HOME)
    const profile = asStub({
      getBotLanes: () => ({ lanes: [], memberships: [] }),
      applyBotChatArchives: async () => {}
    })
    const runtime = asRuntime({
      parts: {
        bots: {
          records: { list: () => [bot], assertEnabled: () => {} },
          lookAround: {
            botOfLook: () => null,
            botOfTidyUp: () => null,
            get: () => ({ runs: [], suggestions: [], dismissals: [], tidyUp: { runs: [] } })
          },
          botItems: {
            existingStore: async () => ({
              archiveItems: async (
                _botId: string,
                chatIds: readonly string[],
                _automationIds: readonly string[]
              ) => {
                batches.push([...chatIds])
                return []
              }
            })
          },
          notifyBotsChanged: vi.fn()
        },
        host: {
          requireStore: () => profile
        },
        orchestration: {
          getExistingOrchestrationDb: () => {
            throw new Error('no orchestration db')
          }
        },
        commands: {
          automations: {
            list: () => [],
            listRunsByAutomation: () => new Map()
          }
        }
      }
    })
    const fakeStore = {
      readOnly: false,
      getConversation: (id: string) => records.get(id) ?? null,
      listConversations: () => {
        throw new Error('full record list must not be read')
      },
      conversationIdsKeyedBy: (_keys: unknown, key: string) =>
        key === workspaceKey ? [...ids] : [],
      getVisibleSessionTabIndex: () => ({ present: false, sessionIds: [] }),
      isSessionInBackground: () => false,
      isSessionTabRetired: () => true,
      latestClearedFrom: () => null,
      lineageRevision: () => ({}),
      conversationCount: () => records.size
    }
    setStructuredAgentSessionHost(
      asStub<StructuredAgentSessionHost>({
        deps: { store: fakeStore },
        reads: { subscriberCount: () => 0 },
        readStatusSummary: () => ({ status: 'idle' })
      })
    )

    const first = await reconcileBotTempChatArchives(runtime, {
      botIds: [bot.id],
      maxCandidates: 100
    })
    expect(first).toEqual({
      archived: [],
      restored: [],
      nextCursor: { botId: bot.id, recordOffset: 100 }
    })
    expect(batches).toEqual([ids.slice(0, 100)])
    const next = await reconcileBotTempChatArchives(runtime, {
      botIds: [bot.id],
      maxCandidates: 100,
      cursor: first.nextCursor
    })
    expect(next).toEqual({ archived: [], restored: [] })
    expect(batches).toEqual([ids.slice(0, 100), ids.slice(100)])
  })

  it('coalesces scheduled full passes and throttles the queued pass', async () => {
    const { store, bot, runtime, getArchives } = await setup()
    addDoneItem(store, bot.id, TASK_CHAT, 'Scheduled work', HOST_TEST_NOW)
    const existingStore = runtime.parts.bots.botItems.existingStore
    const starts: number[] = []
    vi.spyOn(runtime.parts.bots.botItems, 'existingStore').mockImplementation(
      async (open?: boolean) => {
        starts.push(performance.now())
        return existingStore(open)
      }
    )
    const scheduler = createBotTempChatArchiveScheduler(runtime, { minIntervalMs: 40 })
    scheduler.schedule()
    scheduler.schedule()
    scheduler.schedule()
    await scheduler.whenIdle()
    expect(starts).toHaveLength(2)
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(30)
    expect(getArchives().map((entry) => entry.chatId)).toEqual([TASK_CHAT])
  })

  it('chains capped scheduled full scans until every chat is covered', async () => {
    const { rig: r, store, bot, runtime, profile } = await setup()
    const second = testChatId(5)
    expect(await attachChat(r.host, second, 'thread-scheduled-second')).toMatchObject({ ok: true })
    await eventually(() =>
      expect(r.host.collaboratorsForTests().sessions.get(second)?.child?.phase).toBe('ready')
    )
    await r.host.tabs.setSessionTabVisibility(second, false, undefined, { background: true })
    addDoneItem(store, bot.id, TASK_CHAT, 'Scheduled first', HOST_TEST_NOW)
    addDoneItem(store, bot.id, second, 'Scheduled second', HOST_TEST_NOW)
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: expect.arrayContaining([TASK_CHAT, second]),
      restored: []
    })
    addOpenItem(store, bot.id, TASK_CHAT, 'Reopened scheduled first')
    addOpenItem(store, bot.id, second, 'Reopened scheduled second')
    const scheduler = createBotTempChatArchiveScheduler(runtime, {
      maxCandidates: 1,
      minIntervalMs: 5_000
    })
    scheduler.schedule()
    await scheduler.whenIdle()
    expect(activeBotChatArchives(profile.getBotLanes(), bot.id)).toEqual([])
  })

  it('restores a targeted chat past the cap and continues a capped full scan over no-change passes', async () => {
    const { rig: r, store, bot, runtime, profile } = await setup()
    const second = testChatId(4)
    expect(await attachChat(r.host, second, 'thread-second')).toMatchObject({ ok: true })
    await eventually(() =>
      expect(r.host.collaboratorsForTests().sessions.get(second)?.child?.phase).toBe('ready')
    )
    await r.host.tabs.setSessionTabVisibility(second, false, undefined, { background: true })
    addDoneItem(store, bot.id, TASK_CHAT, 'First work', HOST_TEST_NOW)
    addDoneItem(store, bot.id, second, 'Second work', HOST_TEST_NOW)
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: expect.arrayContaining([TASK_CHAT, second]),
      restored: []
    })
    const openFirst = addOpenItem(store, bot.id, TASK_CHAT, 'Reopened first')
    const openSecond = addOpenItem(store, bot.id, second, 'Reopened second')

    const first = await reconcileBotTempChatArchives(runtime, {
      botIds: [bot.id],
      maxCandidates: 1
    })
    expect(first.restored).toEqual([TASK_CHAT])
    expect(first.nextCursor).toEqual({ botId: bot.id, recordOffset: 1 })
    const noChange = await reconcileBotTempChatArchives(runtime, {
      botIds: [bot.id],
      maxCandidates: 1,
      cursor: first.nextCursor
    })
    expect(noChange).toEqual({
      archived: [],
      restored: [],
      nextCursor: { botId: bot.id, recordOffset: 2 }
    })
    const last = await reconcileBotTempChatArchives(runtime, {
      botIds: [bot.id],
      maxCandidates: 1,
      cursor: noChange.nextCursor
    })
    expect(last).toEqual({ archived: [], restored: [second] })
    expect(activeBotChatArchives(profile.getBotLanes(), bot.id)).toEqual([])

    // A trigger names a chat past the cap, independent of cursor slicing.
    for (const [uid, chatId] of [
      [openFirst, TASK_CHAT],
      [openSecond, second]
    ] as const) {
      store.close(
        uid,
        'done',
        'Closed again',
        { kind: 'bot', botId: bot.id, chatId },
        undefined,
        HOST_TEST_NOW + 9_000
      )
    }
    addDoneItem(store, bot.id, TASK_CHAT, 'Newer first', HOST_TEST_NOW + 10_000)
    addDoneItem(store, bot.id, second, 'Newer second', HOST_TEST_NOW + 10_000)
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: expect.arrayContaining([TASK_CHAT, second]),
      restored: []
    })
    addOpenItem(store, bot.id, TASK_CHAT, 'Reopened again')
    addOpenItem(store, bot.id, second, 'Reopened again')
    expect(
      await reconcileBotTempChatArchives(runtime, {
        botIds: [bot.id],
        chatIds: [second],
        maxCandidates: 1
      })
    ).toEqual({ archived: [], restored: [second] })
    expect(
      activeBotChatArchives(profile.getBotLanes(), bot.id).map((entry) => entry.chatId)
    ).toEqual([TASK_CHAT])
    expect(
      await reconcileBotTempChatArchives(runtime, {
        botIds: [bot.id],
        chatIds: [TASK_CHAT],
        maxCandidates: 1
      })
    ).toEqual({ archived: [], restored: [TASK_CHAT] })
  })

  it('removes stale archives for conversations no longer in the record store', async () => {
    const { store, bot, runtime, getArchives } = await setup()
    addDoneItem(store, bot.id, TASK_CHAT, 'Still exists', HOST_TEST_NOW)
    getArchives().push({ botId: bot.id, chatId: testChatId(9), archivedAt: HOST_TEST_NOW })
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [TASK_CHAT],
      restored: []
    })
    expect(info).toHaveBeenCalledWith('[bots] cleaned up stale temp chat archives', { count: 1 })
    expect(getArchives().map((entry) => entry.chatId)).toEqual([TASK_CHAT])
  })

  it('archives through the turn-ended trigger using its chat id', async () => {
    const { store, bot, runtime, getArchives } = await setup()
    addDoneItem(store, bot.id, TASK_CHAT, 'Turn work', HOST_TEST_NOW)
    botTurnEnded(runtime, TASK_CHAT, 'turn-1')
    await eventually(() => expect(getArchives().map((entry) => entry.chatId)).toEqual([TASK_CHAT]))
    await whenBotTempChatArchiveSchedulerIdle(runtime)
    expect(readAgentSessionRecordStore()!.getRecord(TASK_CHAT)).not.toBeNull()
  })

  it('links a removed automation run chat to the item named by its title and review URL', async () => {
    const { rig: r, store, bot, runtime, profile } = await setup()
    await r.host.deps.store.setConversationName(
      TASK_CHAT,
      'Swarm #757262 按单跟进 (Item 1) run 140'
    )
    const item = store.add(
      {
        ownerBotId: bot.id,
        chatId: HOME,
        status: 'working',
        source: { kind: 'automation', title: 'Removed automation' },
        title: 'Historical Swarm item',
        links: [{ kind: 'url', ref: 'http://review.sun.kuro.com/reviews/757262' }]
      },
      { kind: 'bot', botId: bot.id, chatId: HOME }
    ).uid
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [],
      restored: []
    })
    store.close(
      item,
      'done',
      'Finished',
      { kind: 'bot', botId: bot.id, chatId: HOME },
      undefined,
      Date.now() + 10_000
    )
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [TASK_CHAT],
      restored: []
    })
    expect(activeBotChatArchives(profile.getBotLanes(), bot.id)).toEqual([
      { chatId: TASK_CHAT, archivedAt: expect.any(Number) }
    ])
  })
})
