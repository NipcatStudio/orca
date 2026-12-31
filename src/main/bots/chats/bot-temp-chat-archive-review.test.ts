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
import { BOT_ITEMS_OWNER_METHODS } from '../../runtime/rpc/methods/bots/items/owner-methods'
import type { RpcContext } from '../../runtime/rpc/core'
import {
  createBotTempChatArchiveScheduler,
  reconcileBotTempChatArchives,
  scheduleBotTempChatArchiveForItems,
  whenBotTempChatArchiveSchedulerIdle
} from './bot-temp-chat-archive'
import {
  addDoneItem,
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

describe('temp chat archive review fixes', () => {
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
    tmpDir = mkdtempSync(join(tmpdir(), 'orca-temp-chat-archive-review-'))
    let now = HOST_TEST_NOW
    vi.spyOn(Date, 'now').mockImplementation(() => now)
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
    const linkedSessions = new Set<string>()
    const bg = {
      bots: [bot],
      folders: [{ id: HOME_FOLDER_ID, folderPath: join(tmpDir, 'archive-bot') }]
    }
    const profile = {
      getFolderWorkspaces: () => bg.folders,
      getBots: () => bg.bots,
      getBotsIncludingPending: () => bg.bots,
      getBotLanes: () => ({
        lanes: [],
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
            existingStore: async () => asyncItemsRemote(store),
            changed: () => {},
            sendOwedMail: async () => {},
            join: { readCloseGuardLinkViews: async () => [] },
            store: () => ({
              ownerStatusTargets: async (refs: readonly string[], includeWorkLinks: boolean) =>
                store.ownerStatusTargets(refs, includeWorkLinks),
              ownerStatus: async (
                input: Parameters<BotItemsStore['ownerStatus']>[0],
                actor: Parameters<BotItemsStore['ownerStatus']>[1]
              ) => store.ownerStatus(input, actor, Date.now())
            })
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
      setNow: (next: number) => {
        now = next
      }
    }
  }

  it('keeps a review-URL Home item open even with a closed direct item and deleted automation stamp', async () => {
    const { db: d, rig: r, store, bot, runtime } = await setup()
    await r.host.deps.store.setConversationName(
      TASK_CHAT,
      'Swarm #757262 按单跟进 (Item 1) run 140'
    )
    d.botConversationActsFor.recordBotConversationActsFor(TASK_CHAT, {
      actsFor: [{ kind: 'owner' }],
      automationId: 'deleted-auto'
    })
    const homeItem = store.add(
      {
        ownerBotId: bot.id,
        chatId: HOME,
        status: 'working',
        source: { kind: 'automation', title: 'Home review' },
        title: 'Home review item',
        links: [{ kind: 'url', ref: 'http://review.sun.kuro.com/reviews/757262' }]
      },
      { kind: 'bot', botId: bot.id, chatId: HOME }
    ).uid
    addDoneItem(store, bot.id, TASK_CHAT, 'Direct finished work', HOST_TEST_NOW)
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [],
      restored: []
    })
    store.close(
      homeItem,
      'done',
      'Finished review',
      { kind: 'bot', botId: bot.id, chatId: HOME },
      undefined,
      HOST_TEST_NOW + 1_000
    )
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [TASK_CHAT],
      restored: []
    })
  })

  it('reopening a URL-only Home item schedules the review-titled chat and restores it', async () => {
    const { rig: r, store, bot, runtime, profile } = await setup()
    await r.host.deps.store.setConversationName(
      TASK_CHAT,
      'Swarm #757262 按单跟进 (Item 1) run 140'
    )
    const homeItem = store.add(
      {
        ownerBotId: bot.id,
        chatId: HOME,
        status: 'working',
        source: { kind: 'automation', title: 'Home review' },
        title: 'Home review item',
        links: [{ kind: 'url', ref: 'http://review.sun.kuro.com/reviews/757262' }]
      },
      { kind: 'bot', botId: bot.id, chatId: HOME }
    ).uid
    store.close(
      homeItem,
      'done',
      'Finished review',
      { kind: 'bot', botId: bot.id, chatId: HOME },
      undefined,
      HOST_TEST_NOW
    )
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [TASK_CHAT],
      restored: []
    })
    store.set(homeItem, { status: 'working' }, BOT_ACTOR, HOST_TEST_NOW + 1_000)
    await scheduleBotTempChatArchiveForItems(runtime, {
      items: [{ uid: homeItem, chatId: HOME, ownerBotId: bot.id }]
    })
    await whenBotTempChatArchiveSchedulerIdle(runtime)
    expect(activeBotChatArchives(profile.getBotLanes(), bot.id)).toEqual([])
    expect(profile.getBotLanes().archivedChats).toEqual([
      expect.objectContaining({ chatId: TASK_CHAT, restoredAt: expect.any(Number) })
    ])
  })

  it('batch closing and reopening items on Home schedules every linked chat', async () => {
    const {
      rig: r,
      store,
      bot,
      runtime,
      automations,
      automationRuns,
      profile,
      setNow
    } = await setup()
    const second = testChatId(4)
    expect(await attachChat(r.host, second, 'thread-second')).toMatchObject({ ok: true })
    await eventually(() =>
      expect(r.host.collaboratorsForTests().sessions.get(second)?.child?.phase).toBe('ready')
    )
    await r.host.tabs.setSessionTabVisibility(second, false, undefined, { background: true })
    const autoA = makeAuto('auto-batch-a', bot.id, HOME, false)
    const autoB = makeAuto('auto-batch-b', bot.id, HOME, false)
    automations.push(autoA, autoB)
    automationRuns.set(autoA.id, [{ chatSessionId: TASK_CHAT }])
    automationRuns.set(autoB.id, [{ chatSessionId: second }])
    const addLinked = (title: string, automationId: string): string =>
      store.add(
        {
          ownerBotId: bot.id,
          chatId: HOME,
          status: 'working',
          source: { kind: 'automation', title },
          title,
          links: [{ kind: 'automation', ref: automationId }]
        },
        { kind: 'bot', botId: bot.id, chatId: HOME }
      ).uid
    const itemA = addLinked('Batch A', autoA.id)
    const itemB = addLinked('Batch B', autoB.id)
    const method = BOT_ITEMS_OWNER_METHODS.find(
      (entry) => entry.name === 'bots.items.owner.status'
    )!
    const context = { runtime } as unknown as RpcContext
    const setStatus = async (status: 'done' | 'working'): Promise<void> => {
      const params = method.params.parse({ botId: bot.id, items: [itemA, itemB], status })
      await method.handler(params, context)
      await whenBotTempChatArchiveSchedulerIdle(runtime)
    }
    await setStatus('done')
    expect(
      activeBotChatArchives(profile.getBotLanes(), bot.id)
        .map((entry) => entry.chatId)
        .sort()
    ).toEqual([TASK_CHAT, second].sort())
    setNow(HOST_TEST_NOW + 5_000)
    await setStatus('working')
    expect(activeBotChatArchives(profile.getBotLanes(), bot.id)).toEqual([])
    setNow(HOST_TEST_NOW + 10_000)
    await setStatus('done')
    expect(
      activeBotChatArchives(profile.getBotLanes(), bot.id)
        .map((entry) => entry.chatId)
        .sort()
    ).toEqual([TASK_CHAT, second].sort())
  })

  it('drops an archive decision when the item reopens during its asynchronous snapshot read', async () => {
    const { store, bot, runtime, getArchives } = await setup()
    const done = addDoneItem(store, bot.id, TASK_CHAT, 'Racy snapshot work', HOST_TEST_NOW)
    const existingStore = runtime.parts.bots.botItems.existingStore!
    let raced = false
    vi.spyOn(runtime.parts.bots.botItems, 'existingStore').mockImplementation(
      async (open?: boolean) => {
        const remote = await existingStore(open)
        if (!remote) {
          return remote
        }
        const archiveItems = remote.archiveItems
        return {
          ...remote,
          archiveItems: async (
            ...args: Parameters<typeof remote.archiveItems>
          ): Promise<Awaited<ReturnType<typeof remote.archiveItems>>> => {
            const facts = await archiveItems(...args)
            if (!raced) {
              raced = true
              store.set(done, { status: 'working' }, BOT_ACTOR, HOST_TEST_NOW + 1_000)
            }
            return facts
          }
        }
      }
    )
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [],
      restored: []
    })
    expect(getArchives()).toEqual([])
  })

  it('keeps an item reopened during the asynchronous host work read', async () => {
    const { rig: r, store, bot, runtime, getArchives } = await setup()
    const done = addDoneItem(store, bot.id, TASK_CHAT, 'Journal race work', HOST_TEST_NOW)
    const currentWork = r.host.currentWork.bind(r.host)
    let raced = false
    vi.spyOn(r.host, 'currentWork').mockImplementation(async (id, options) => {
      const work = await currentWork(id, options)
      if (!raced && id === TASK_CHAT) {
        raced = true
        store.set(done, { status: 'working' }, BOT_ACTOR, HOST_TEST_NOW + 1_000)
      }
      return work
    })
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [],
      restored: []
    })
    expect(getArchives()).toEqual([])
  })

  it('does not archive when the host becomes busy inside the persistence callback', async () => {
    const { rig: r, store, bot, runtime, profile, getArchives } = await setup()
    addDoneItem(store, bot.id, TASK_CHAT, 'Busy host work', HOST_TEST_NOW)
    const original = profile.applyBotChatArchives
    let raced = false
    profile.applyBotChatArchives = async (updates, options) => {
      if (!raced) {
        raced = true
        vi.spyOn(r.host, 'readStatusSummary').mockReturnValue({ status: 'working' } as never)
      }
      const accepted = options?.accept ? updates.filter(options.accept) : updates
      return original(accepted)
    }
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [],
      restored: []
    })
    expect(getArchives()).toEqual([])
  })
  it('keeps an open Home item when its review reference appears in the title during the first read', async () => {
    const { rig: r, store, bot, runtime, getArchives } = await setup()
    const homeItem = store.add(
      {
        ownerBotId: bot.id,
        chatId: HOME,
        status: 'working',
        source: { kind: 'automation', title: 'Home review' },
        title: 'Home review item',
        links: [{ kind: 'url', ref: 'http://review.sun.kuro.com/reviews/757262' }]
      },
      { kind: 'bot', botId: bot.id, chatId: HOME }
    ).uid
    addDoneItem(store, bot.id, TASK_CHAT, 'Direct finished work', HOST_TEST_NOW)
    const existingStore = runtime.parts.bots.botItems.existingStore!
    let retitled = false
    vi.spyOn(runtime.parts.bots.botItems, 'existingStore').mockImplementation(
      async (open?: boolean) => {
        const remote = await existingStore(open)
        if (!remote) {
          return remote
        }
        const archiveItems = remote.archiveItems
        return {
          ...remote,
          archiveItems: async (
            ...args: Parameters<typeof remote.archiveItems>
          ): Promise<Awaited<ReturnType<typeof remote.archiveItems>>> => {
            const facts = await archiveItems(...args)
            if (!retitled) {
              retitled = true
              await r.host.deps.store.setConversationName(
                TASK_CHAT,
                'Swarm #757262 按单跟进 (Item 1) run 140'
              )
            }
            return facts
          }
        }
      }
    )
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [],
      restored: []
    })
    expect(getArchives()).toEqual([])
    expect(store.get(homeItem)?.status).toBe('working')
  })

  async function archivedReview() {
    const context = await setup()
    const { store, bot, runtime, rig } = context
    store.add(
      {
        ownerBotId: bot.id,
        chatId: HOME,
        status: 'working',
        source: { kind: 'automation', title: 'Home review' },
        title: 'Home review item',
        links: [{ kind: 'url', ref: 'https://example.com/reviews/757262' }]
      },
      { kind: 'bot', botId: bot.id, chatId: HOME }
    )
    addDoneItem(store, bot.id, TASK_CHAT, 'Direct finished work', HOST_TEST_NOW)
    const reconcile = () => reconcileBotTempChatArchives(runtime, { chatIds: [TASK_CHAT] })
    expect((await reconcile()).archived).toEqual([TASK_CHAT])
    const setReference = (linked: boolean) =>
      rig.host.deps.store.setConversationName(
        TASK_CHAT,
        linked ? 'Swarm #757262 (Item 1) run 140' : 'Finished work'
      )
    return { ...context, reconcile, setReference }
  }

  it('restores an archived chat when its first read gains an open Home review reference', async () => {
    const { runtime, store, reconcile, setReference, getArchives } = await archivedReview()
    const remote = asyncItemsRemote(store)
    vi.spyOn(runtime.parts.bots.botItems, 'existingStore').mockResolvedValue(remote)
    vi.spyOn(remote, 'archiveItems').mockImplementationOnce(async (...args) => {
      const facts = store.archiveItems(...args)
      await setReference(true)
      return facts
    })
    expect((await reconcile()).restored).toEqual([TASK_CHAT])
    expect(getArchives()[0]?.restoredAt).toEqual(expect.any(Number))
  })

  it.each(['validation', 'accept'])(
    'keeps an archive when its only open reference disappears at %s',
    async (phase) => {
      const { runtime, store, profile, reconcile, setReference, getArchives } =
        await archivedReview()
      await setReference(true)
      const before = getArchives()
      if (phase === 'validation') {
        const remote = asyncItemsRemote(store)
        vi.spyOn(runtime.parts.bots.botItems, 'existingStore').mockResolvedValue(remote)
        const read = remote.archiveItems
        vi.spyOn(remote, 'archiveItems')
          .mockImplementationOnce(read)
          .mockImplementationOnce(async (...args) => {
            const facts = await read(...args)
            await setReference(false)
            return facts
          })
      } else {
        const apply = profile.applyBotChatArchives
        profile.applyBotChatArchives = async (updates, options) => {
          await setReference(false)
          return apply(updates, options)
        }
      }
      expect((await reconcile()).restored).toEqual([])
      expect(getArchives()).toEqual(before)
    }
  )

  it('rescans a reopened chat after unrelated comments invalidate the entire initial read batch', async () => {
    const { store, bot, runtime, itemWrites, getArchives } = await setup()
    const done = addDoneItem(store, bot.id, TASK_CHAT, 'Archived work', HOST_TEST_NOW)
    const reconcile = () => reconcileBotTempChatArchives(runtime, { chatIds: [TASK_CHAT] })
    expect((await reconcile()).archived).toEqual([TASK_CHAT])
    store.set(done, { status: 'working' }, BOT_ACTOR, HOST_TEST_NOW + 1_000)
    const remote = asyncItemsRemote(store)
    vi.spyOn(runtime.parts.bots.botItems, 'existingStore').mockResolvedValue(remote)
    let comments = 3
    vi.spyOn(remote, 'archiveItems').mockImplementation(async (...args) => {
      const facts = store.archiveItems(...args)
      if (comments > 0) {
        comments -= 1
        itemWrites.sent('comment', ['unrelated'])
        itemWrites.bump()
      }
      return facts
    })
    expect((await reconcile()).restored).toEqual([TASK_CHAT])
    expect(getArchives()[0]?.restoredAt).toEqual(expect.any(Number))
  })

  it('restores after an unrelated item write during validation and a subsequent reopen', async () => {
    const { store, bot, runtime, getArchives, itemWrites } = await setup()
    const done = addDoneItem(store, bot.id, TASK_CHAT, 'Archived work', HOST_TEST_NOW)
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [TASK_CHAT],
      restored: []
    })
    store.set(done, { status: 'working' }, BOT_ACTOR, HOST_TEST_NOW + 1_000)
    const existingStore = runtime.parts.bots.botItems.existingStore!
    let reads = 0
    vi.spyOn(runtime.parts.bots.botItems, 'existingStore').mockImplementation(
      async (open?: boolean) => {
        const remote = await existingStore(open)
        if (!remote) {
          return remote
        }
        const archiveItems = remote.archiveItems
        return {
          ...remote,
          archiveItems: async (
            ...args: Parameters<typeof remote.archiveItems>
          ): Promise<Awaited<ReturnType<typeof remote.archiveItems>>> => {
            reads += 1
            if (reads === 2) {
              itemWrites.bump()
              store.set(done, { status: 'working' }, BOT_ACTOR, HOST_TEST_NOW + 2_000)
            }
            return archiveItems(...args)
          }
        }
      }
    )
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [],
      restored: [TASK_CHAT]
    })
    expect(getArchives()).toEqual([
      expect.objectContaining({ chatId: TASK_CHAT, restoredAt: expect.any(Number) })
    ])
  })

  it('rescans a root whose update was rejected by the persistence guard', async () => {
    const { store, bot, runtime, profile, getArchives, itemWrites } = await setup()
    addDoneItem(store, bot.id, TASK_CHAT, 'Guarded work', HOST_TEST_NOW)
    const original = profile.applyBotChatArchives
    let applyCalls = 0
    let bumped = false
    profile.applyBotChatArchives = async (updates, options) => {
      applyCalls += 1
      if (!bumped) {
        bumped = true
        itemWrites.bump()
      }
      const accepted = options?.accept ? updates.filter(options.accept) : updates
      return original(accepted)
    }
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [TASK_CHAT],
      restored: []
    })
    expect(applyCalls).toBe(2)
    expect(getArchives()).toEqual([expect.objectContaining({ chatId: TASK_CHAT })])
  })

  it('does not archive a chat reopened and hidden again inside the persistence callback', async () => {
    const { rig: r, store, bot, runtime, profile, getArchives } = await setup()
    addDoneItem(store, bot.id, TASK_CHAT, 'Reopened work', HOST_TEST_NOW)
    const original = profile.applyBotChatArchives
    let raced = false
    profile.applyBotChatArchives = async (updates, options) => {
      if (!raced) {
        raced = true
        await r.host.deps.store.setSessionTabVisibility(TASK_CHAT, true, undefined, {
          now: HOST_TEST_NOW + 1_000
        })
        await r.host.tabs.setSessionTabVisibility(TASK_CHAT, false, undefined, { background: true })
      }
      const accepted = options?.accept ? updates.filter(options.accept) : updates
      return original(accepted)
    }
    expect(await reconcileBotTempChatArchives(runtime, { botIds: [bot.id] })).toEqual({
      archived: [],
      restored: []
    })
    expect(getArchives()).toEqual([])
  })

  it('rescans a full continuation from the first record when overflown targets request a full pass', async () => {
    const workspaceKey = folderWorkspaceKey('fw-full-rescan')
    const ids = [0, 1, 2].map((index) =>
      testOrcaSessionId(`40000000-0000-4000-8000-${(index + 1).toString(16).padStart(12, '0')}`)
    )
    const records = new Map<string, ReturnType<typeof agentSessionConversationView>>(
      ids.map((sessionId) => [
        sessionId,
        agentSessionConversationView(
          agentSessionRecordFixture({ sessionId, location: botLoc(workspaceKey) })
        )
      ])
    )
    const bot = { ...makeBot(HOME), id: 'bot-rescan', folderWorkspaceId: 'fw-full-rescan' }
    const overflow = Array.from({ length: 201 }, (_, index) =>
      testOrcaSessionId(`50000000-0000-4000-8000-${(index + 1).toString(16).padStart(12, '0')}`)
    )
    const calls: (readonly string[])[] = []
    let scheduler: ReturnType<typeof createBotTempChatArchiveScheduler> | undefined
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
              archiveItems: async (_botId: string, chatIds: readonly string[]) => {
                calls.push(chatIds)
                if (calls.length === 1) {
                  scheduler!.schedule({ chatIds: overflow })
                }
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
    scheduler = createBotTempChatArchiveScheduler(runtime, {
      maxCandidates: 1,
      maxRecords: 1,
      minIntervalMs: 10
    })
    scheduler.schedule()
    await scheduler.whenIdle()
    expect(calls.filter((entry) => entry.includes(ids[0]!))).toHaveLength(2)
    expect(calls.some((entry) => entry.includes(ids[1]!))).toBe(true)
    expect(calls.some((entry) => entry.includes(ids[2]!))).toBe(true)
  })
})
