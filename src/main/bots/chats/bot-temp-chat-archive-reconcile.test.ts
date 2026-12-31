import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Automation } from '#shared/automations/automation-definition'
import { agentSessionConversationView } from '#shared/agent-session/lifecycle/leases/agent-session-conversation-view'
import type { OrcaSessionId } from '#shared/agent-session/identity/orca-session-address'
import { testOrcaSessionId } from '#shared/agent-session/identity/orca-session-address-test-fixture'
import { BOT_WORK_CHOICE_DEFAULTS } from '#shared/bots/settings/bot-work-choices'
import type { BotChatArchive, BotChatArchiveApplyOptions } from '#shared/bots/bot-lanes'
import { activeBotChatArchives } from '#shared/bots/bot-temp-chat-archive'
import { folderWorkspaceKey } from '#shared/workspace/identity/workspace-scope'
import { setStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { StructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-host'
import { agentSessionRecordFixture } from '../../native-chat/testing/agent-session-record-test-fixture'
import {
  createQueuedMessageTestRig,
  type QueuedMessageTestRig
} from '../../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'
import { HOST_TEST_NOW } from '../../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import { eventually } from '../../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig-provider.test-fixture'
import { OrchestrationDb } from '../../runtime/orchestration/db/orchestration-db'
import { withCatalogReads } from '../../runtime/construction/test-context/catalog-reads-fixture'
import { BotItemWriteRevisions } from '../items/bot-item-write-revisions'
import { BotItemsStore } from '../items/bot-items-store'
import {
  createBotTempChatArchiveScheduler,
  reconcileBotTempChatArchives,
  scheduleBotTempChatArchiveForItems,
  scheduleBotTempChatArchiveReconcile,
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
  TASK_CHAT
} from './bot-finished-chat-close.test-fixture'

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

  it('links persisted automation origins after 101 runs evict the first run from history', async () => {
    const { db: d, store, bot, runtime, automations, automationRuns } = await setup()
    const automation = asStub<Automation>({
      ...makeAuto('auto-evicted', bot.id, HOME, false),
      bot: { botId: bot.id, runsIn: 'new', resultsTo: 'chat' }
    })
    automations.push(automation)
    automationRuns.set(
      automation.id,
      Array.from({ length: 100 }, () => ({ chatSessionId: null }))
    )
    d.botConversationActsFor.recordBotConversationActsFor(TASK_CHAT, {
      actsFor: [{ kind: 'owner' }],
      automationId: automation.id
    })
    const item = store.add(
      {
        ownerBotId: bot.id,
        chatId: HOME,
        status: 'working',
        source: { kind: 'automation', title: 'Home work' },
        title: 'Evicted run item',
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
  })

  it('links persisted automation origins after a one-time wait automation is deleted', async () => {
    const { db: d, store, bot, runtime } = await setup()
    d.botConversationActsFor.recordBotConversationActsFor(TASK_CHAT, {
      actsFor: [{ kind: 'owner' }],
      automationId: 'deleted-wait'
    })
    const item = store.add(
      {
        ownerBotId: bot.id,
        chatId: HOME,
        status: 'working',
        source: { kind: 'automation', title: 'Deleted wait' },
        title: 'Wait item',
        links: [{ kind: 'automation', ref: 'deleted-wait' }]
      },
      { kind: 'bot', botId: bot.id, chatId: HOME }
    ).uid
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
  })

  it('waits for both direct and automation-linked items before archiving', async () => {
    const { db: d, store, bot, runtime, getArchives } = await setup()
    d.botConversationActsFor.recordBotConversationActsFor(TASK_CHAT, {
      actsFor: [{ kind: 'owner' }],
      automationId: 'auto-mixed'
    })
    addDoneItem(store, bot.id, TASK_CHAT, 'Direct done', HOST_TEST_NOW)
    const linkedOpen = store.add(
      {
        ownerBotId: bot.id,
        chatId: HOME,
        status: 'working',
        source: { kind: 'automation', title: 'Automation item' },
        title: 'Still working',
        links: [{ kind: 'automation', ref: 'auto-mixed' }]
      },
      { kind: 'bot', botId: bot.id, chatId: HOME }
    ).uid
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [],
      restored: []
    })
    expect(getArchives()).toEqual([])
    store.close(
      linkedOpen,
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
  })

  it('targeted item reopen restores automation-linked archived chats and falls back when links are missing', async () => {
    const { db: d, store, bot, runtime, automations, automationRuns, profile } = await setup()
    const automation = asStub<Automation>({
      ...makeAuto('auto-target', bot.id, HOME, false),
      bot: { botId: bot.id, runsIn: 'new', resultsTo: 'chat' }
    })
    automations.push(automation)
    automationRuns.set(automation.id, [])
    d.botConversationActsFor.recordBotConversationActsFor(TASK_CHAT, {
      actsFor: [{ kind: 'owner' }],
      automationId: automation.id
    })
    const item = store.add(
      {
        ownerBotId: bot.id,
        chatId: HOME,
        status: 'working',
        source: { kind: 'automation', title: 'Automation item' },
        title: 'Targeted item',
        links: [{ kind: 'automation', ref: automation.id }]
      },
      { kind: 'bot', botId: bot.id, chatId: HOME }
    )
    store.close(
      item.uid,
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
    expect(activeBotChatArchives(profile.getBotLanes(), bot.id)).toHaveLength(1)
    store.set(item.uid, { status: 'working' }, BOT_ACTOR, HOST_TEST_NOW + 1_000)
    await scheduleBotTempChatArchiveForItems(runtime, {
      items: [{ uid: item.uid, chatId: HOME, ownerBotId: bot.id }]
    })
    await whenBotTempChatArchiveSchedulerIdle(runtime)
    expect(activeBotChatArchives(profile.getBotLanes(), bot.id)).toEqual([])
    expect(profile.getBotLanes().archivedChats).toEqual([
      expect.objectContaining({ chatId: TASK_CHAT, restoredAt: expect.any(Number) })
    ])

    // Without a readable item link, the trigger falls back to a bounded bot sweep.
    store.close(
      item.uid,
      'done',
      'Finished again',
      { kind: 'bot', botId: bot.id, chatId: HOME },
      undefined,
      HOST_TEST_NOW + 2_000
    )
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [TASK_CHAT],
      restored: []
    })
    const links = vi.spyOn(store, 'links').mockRejectedValue(new Error('links unavailable'))
    store.set(item.uid, { status: 'working' }, BOT_ACTOR, HOST_TEST_NOW + 3_000)
    await scheduleBotTempChatArchiveForItems(runtime, {
      items: [{ uid: item.uid, chatId: HOME, ownerBotId: bot.id }]
    })
    await whenBotTempChatArchiveSchedulerIdle(runtime)
    expect(activeBotChatArchives(profile.getBotLanes(), bot.id)).toEqual([])
    links.mockRestore()
  })

  it('rechecks tabs and item writes inside the persistence callback before archiving', async () => {
    const { rig: r, store, bot, runtime, profile, getArchives, itemWrites } = await setup()
    addDoneItem(store, bot.id, TASK_CHAT, 'Racy work', HOST_TEST_NOW)
    let raced = false
    const original = profile.applyBotChatArchives
    profile.applyBotChatArchives = async (updates, options) => {
      if (!raced) {
        raced = true
        await r.host.tabs.setSessionTabVisibility(TASK_CHAT, true)
      }
      const accepted = options?.accept ? updates.filter(options.accept) : updates
      return original(accepted)
    }
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [],
      restored: []
    })
    expect(getArchives()).toEqual([])

    await r.host.tabs.setSessionTabVisibility(TASK_CHAT, false, undefined, { background: true })
    const originalAgain = profile.applyBotChatArchives
    profile.applyBotChatArchives = async (updates, options) => {
      itemWrites.bump()
      const accepted = options?.accept ? updates.filter(options.accept) : updates
      return originalAgain(accepted)
    }
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [],
      restored: []
    })
    expect(getArchives()).toEqual([])
  })

  it('retries archive evaluation after the viewing tab closes or its last subscriber leaves', async () => {
    const runtimeRef: { current?: Awaited<ReturnType<typeof setup>>['runtime'] } = {}
    const scheduleAfterLeave = (sessionId: string): void => {
      if (runtimeRef.current) {
        scheduleBotTempChatArchiveReconcile(runtimeRef.current, { chatIds: [sessionId] })
      }
    }
    const {
      rig: r,
      store,
      bot,
      runtime,
      profile
    } = await setup(TASK_CHAT, {
      onSessionTabHidden: (sessionId) => scheduleAfterLeave(sessionId),
      onSessionLastViewerLeft: (sessionId) => scheduleAfterLeave(sessionId)
    })
    runtimeRef.current = runtime
    addDoneItem(store, bot.id, TASK_CHAT, 'Viewed work', HOST_TEST_NOW)
    await r.host.tabs.setSessionTabVisibility(TASK_CHAT, true)
    scheduleBotTempChatArchiveReconcile(runtime, { chatIds: [TASK_CHAT] })
    await whenBotTempChatArchiveSchedulerIdle(runtime)
    expect(activeBotChatArchives(profile.getBotLanes(), bot.id)).toEqual([])
    await r.host.tabs.setSessionTabVisibility(TASK_CHAT, false, undefined, { background: true })
    await eventually(() =>
      expect(activeBotChatArchives(profile.getBotLanes(), bot.id)).toHaveLength(1)
    )
    await whenBotTempChatArchiveSchedulerIdle(runtime)

    // Re-open work on another pass while a viewer remains subscribed.
    const reopened = addOpenItem(store, bot.id, TASK_CHAT, 'Reopened work')
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [],
      restored: [TASK_CHAT]
    })
    store.close(
      reopened,
      'done',
      'Reopened work finished',
      { kind: 'bot', botId: bot.id, chatId: TASK_CHAT },
      undefined,
      HOST_TEST_NOW + 500
    )
    const unsubscribe = await r.host.subscribe({
      id: 'archive-viewer',
      sessionId: TASK_CHAT,
      emit: () => {}
    })
    await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })
    expect(activeBotChatArchives(profile.getBotLanes(), bot.id)).toEqual([])
    unsubscribe()
    await eventually(() =>
      expect(activeBotChatArchives(profile.getBotLanes(), bot.id)).toHaveLength(1)
    )
    await whenBotTempChatArchiveSchedulerIdle(runtime)
  })

  it('batches stale archive cleanup without walking every archive each pass', async () => {
    const { bot, runtime, getArchives } = await setup()
    const stale = Array.from({ length: 105 }, (_, index) => ({
      botId: bot.id,
      chatId: testOrcaSessionId(
        `9a1c4c55-1f7e-4c55-9d43-${(0x3000 + index).toString(16).padStart(12, '0')}`
      ),
      archivedAt: HOST_TEST_NOW
    }))
    getArchives().push(...stale)
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    const first = await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })
    expect(first).toEqual({
      archived: [],
      restored: [],
      nextCursor: {
        botId: bot.id,
        recordOffset: 0,
        scanComplete: true,
        archiveOffset: 0
      }
    })
    expect(getArchives()).toHaveLength(5)
    expect(info).toHaveBeenCalledWith('[bots] cleaned up stale temp chat archives', { count: 100 })
    const second = await reconcileBotTempChatArchives(runtime, {
      botIds: [bot.id],
      cursor: first.nextCursor
    })
    expect(second).toEqual({ archived: [], restored: [] })
    expect(getArchives()).toEqual([])
    expect(info).toHaveBeenCalledWith('[bots] cleaned up stale temp chat archives', { count: 5 })
  })

  it('limits the merged pending targeted chat set to 200 across requests', async () => {
    const ids = Array.from({ length: 450 }, (_, index) =>
      testOrcaSessionId(`20000000-0000-4000-8000-${(index + 1).toString(16).padStart(12, '0')}`)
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
    const scheduler = createBotTempChatArchiveScheduler(runtime, {
      maxCandidates: 100,
      maxRecords: 400,
      minIntervalMs: 10
    })
    scheduler.schedule({ chatIds: ids.slice(0, 150) })
    scheduler.schedule({ chatIds: ids.slice(150, 300) })
    scheduler.schedule({ chatIds: ids.slice(300, 450) })
    await scheduler.whenIdle()
    expect(batches[0]).toHaveLength(150)
    expect(batches[1]).toHaveLength(200)
    expect(batches[1]).toEqual(ids.slice(150, 350))
    expect(batches.slice(2).every((batch) => batch.length <= 100)).toBe(true)
  })

  it('throttles targeted requests', async () => {
    const { runtime } = await setup()
    const existingStore = runtime.parts.bots.botItems.existingStore
    const starts: number[] = []
    vi.spyOn(runtime.parts.bots.botItems, 'existingStore').mockImplementation(
      async (open?: boolean) => {
        starts.push(performance.now())
        return existingStore(open)
      }
    )
    const scheduler = createBotTempChatArchiveScheduler(runtime, { minIntervalMs: 40 })
    scheduler.schedule({ chatIds: [TASK_CHAT] })
    scheduler.schedule({ chatIds: [TASK_CHAT] })
    await scheduler.whenIdle()
    expect(starts).toHaveLength(2)
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(30)
  })

  it('keeps a truncated bot sweep scoped while a new bot request runs independently', async () => {
    const idsFor = (prefix: string): OrcaSessionId[] =>
      [1, 2].map((n) =>
        testOrcaSessionId(`30000000-0000-4000-8000-${prefix}${String(n).padStart(10, '0')}`)
      )
    const idsA = idsFor('aa')
    const idsB = idsFor('bb')
    const idsC = idsFor('cc')
    const workspaceA = folderWorkspaceKey('fw-a')
    const workspaceB = folderWorkspaceKey('fw-b')
    const workspaceC = folderWorkspaceKey('fw-c')
    const records = new Map<string, ReturnType<typeof agentSessionConversationView>>([
      ...idsA.map(
        (sessionId) =>
          [
            sessionId,
            agentSessionConversationView(
              agentSessionRecordFixture({ sessionId, location: botLoc(workspaceA) })
            )
          ] as const
      ),
      ...idsB.map(
        (sessionId) =>
          [
            sessionId,
            agentSessionConversationView(
              agentSessionRecordFixture({ sessionId, location: botLoc(workspaceB) })
            )
          ] as const
      ),
      ...idsC.map(
        (sessionId) =>
          [
            sessionId,
            agentSessionConversationView(
              agentSessionRecordFixture({ sessionId, location: botLoc(workspaceC) })
            )
          ] as const
      )
    ])
    const bots = [
      { ...makeBot(HOME), id: 'bot-a', folderWorkspaceId: 'fw-a' },
      { ...makeBot(HOME), id: 'bot-b', folderWorkspaceId: 'fw-b' },
      { ...makeBot(HOME), id: 'bot-c', folderWorkspaceId: 'fw-c' }
    ]
    const calls: { botId: string; chatIds: readonly string[] }[] = []
    const profile = asStub({
      getBotLanes: () => ({ lanes: [], memberships: [] }),
      applyBotChatArchives: async () => {}
    })
    const runtime = asRuntime({
      parts: {
        bots: {
          records: { list: () => bots, assertEnabled: () => {} },
          lookAround: {
            botOfLook: () => null,
            botOfTidyUp: () => null,
            get: () => ({ runs: [], suggestions: [], dismissals: [], tidyUp: { runs: [] } })
          },
          botItems: {
            existingStore: async () => ({
              archiveItems: async (
                botId: string,
                chatIds: readonly string[],
                _automationIds: readonly string[],
                _references?: readonly { itemNumber: number; urlToken: string }[]
              ) => {
                calls.push({ botId, chatIds })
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
      conversationIdsKeyedBy: (_keys: unknown, key: string) => {
        if (key === workspaceA) {
          return [...idsA]
        }
        if (key === workspaceB) {
          return [...idsB]
        }
        return key === workspaceC ? [...idsC] : []
      },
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
    const scheduler = createBotTempChatArchiveScheduler(runtime, {
      maxCandidates: 1,
      maxRecords: 10,
      minIntervalMs: 10
    })
    scheduler.schedule({ botIds: ['bot-b'] })
    scheduler.schedule({ botIds: ['bot-a'] })
    await scheduler.whenIdle()
    const calledBots = new Set(calls.map((entry) => entry.botId))
    expect(calledBots).toContain('bot-a')
    expect(calledBots).toContain('bot-b')
    expect(calledBots).not.toContain('bot-c')
    const botACalls = calls.filter((entry) => entry.botId === 'bot-a')
    expect(
      botACalls.every((entry) => entry.chatIds.every((id) => idsA.includes(id as OrcaSessionId)))
    ).toBe(true)
    const botBCalls = calls.filter((entry) => entry.botId === 'bot-b')
    expect(botBCalls.length).toBeGreaterThanOrEqual(2)
    expect(
      botBCalls.every((entry) => entry.chatIds.every((id) => idsB.includes(id as OrcaSessionId)))
    ).toBe(true)
  })
})
