import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { AgentJournalMessageItem } from '../../shared/agent-session/journal/agent-session-journal-types'
import type { BotAgent } from '../../shared/bot-types'
import { OWNER_ACTS_FOR } from '../../shared/bots/bot-acts-for'
import { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import { readBotActiveWork } from './bot-active-work-read'
import type { BotItemRecord } from './bot-items-schema'
import { BotItemsStore } from './bot-items-store'
import { localBotHomeFilesystem } from './bot-home'
import { botRecentChatsSection } from './bot-recent-chats'
import { botShareAsker } from './team-share/bot-share-chats'
import { createBotTurnAudience } from './bot-turn-audience'
import { createBotTurnContext } from './bot-turn-context'
import { createBotTurnNotes } from './bot-turn-notes'
import type { BotLaneStore } from '../../shared/bots/bot-lanes'
import { BotWorkRecord } from './bot-work-record'
import type { BotWorkRow } from './bot-work-store'
import type { BotWorkWorker } from './bot-work-types'
import {
  getStructuredAgentSessionHost,
  setStructuredAgentSessionHost
} from '../native-chat/agent-session-wire/host/structured-agent-session-registry'

const BOT = 'bot-1'
const OWNER_CHAT = '11111111-1111-4111-8111-111111111111'
const TEAMMATE_CHAT = '22222222-2222-4222-8222-222222222222'
const NOW = 1_800_000_000_000

let directory = ''
let db: OrchestrationDb
let items: BotItemsStore

const KIM_SHARE = {
  kind: 'account' as const,
  shareId: 'share-2',
  accountId: 'acct-2',
  name: 'Kim',
  email: 'kim@example.com',
  addedAt: 1
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'orca-bot-turn-notes-'))
  writeFileSync(join(directory, 'SOUL.md'), '# Bot\n')
  writeFileSync(join(directory, 'MEMORY.md'), '# Memory\n')
  db = new OrchestrationDb(join(directory, 'orchestration.db'))
  db.recordBotConversationActsFor(OWNER_CHAT, { actsFor: [...OWNER_ACTS_FOR] })
  // As a teammate's New chat records it (startBotShareSession).
  db.recordBotConversationActsFor(TEAMMATE_CHAT, {
    actsFor: [
      botShareAsker({ shares: [KIM_SHARE] }, { kind: 'bot-share', botId: BOT, accountId: 'acct-2' })
    ]
  })
  items = BotItemsStore.open(':memory:')
  for (const [chatId, title, actsForAccounts] of [
    [OWNER_CHAT, 'Owner invite delay', null],
    [TEAMMATE_CHAT, 'Teammate report draft', ['acct-2']]
  ] as const) {
    items.add(
      {
        ownerBotId: BOT,
        chatId,
        source: { kind: 'home', title: null },
        actsForAccounts,
        title,
        status: 'working',
        links: []
      },
      { kind: 'bot', botId: BOT, chatId }
    )
  }
})
afterEach(() => {
  items.dispose()
  db.close()
  rmSync(directory, { recursive: true, force: true })
})

// The runtime members the live-work read uses: the real item store, and no workers.
const runtime = () =>
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: readBotActiveWork reads only these members
  ({
    botItems: {
      store: () => ({
        list: async (query: Parameters<BotItemsStore['list']>[0]) => items.list(query)
      }),
      views: async (records: BotItemRecord[]) =>
        records.map((record) => ({ ...record, links: [], wait: null, chat: { id: record.chatId } }))
    },
    botWork: { listActive: async () => [] }
  }) as never

async function turnText(
  sessionId: string,
  typedBy?: AgentJournalMessageItem['typedBy'],
  { agent, recentTitle = 'Owner debugging chat' }: { agent?: BotAgent; recentTitle?: string } = {}
): Promise<string> {
  const notes = createBotTurnNotes({
    audience: createBotTurnAudience({
      getOrchestrationDb: () => db,
      getExistingOrchestrationDb: () => db,
      listAutomationRuns: () => [],
      showAutomation: () => {
        throw new Error('none')
      },
      lookAround: { botOfLook: () => null, botOfTidyUp: () => null }
    }),
    agent: () => agent,
    recentChats: async (_botId, _sessionId, sessionAgent) =>
      botRecentChatsSection(
        'Bot',
        [
          {
            id: OWNER_CHAT,
            title: recentTitle,
            lastActivityAt: NOW - 60_000,
            lastSaid: 'Owner reply',
            workers: [],
            self: false
          }
        ],
        NOW,
        sessionAgent
      ),
    activeWork: (botId, scope, turn) => readBotActiveWork(runtime(), botId, scope, turn),
    bot: () => ({ shares: [KIM_SHARE] }),
    // Each fixture chat is its own session.
    routeIdleItems: () => (chatId) => chatId
  })
  const context = createBotTurnContext(
    localBotHomeFilesystem,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    notes.recentChats,
    notes.turnNote
  )
  context.launched(
    sessionId,
    BOT,
    directory,
    { soul: '# Bot\n', memory: '# Memory\n' },
    true,
    {
      block: '',
      name: 'Bot',
      delivered: true,
      rebuilt: false,
      recorded: null
    },
    false
  )
  const hi: AgentJournalMessageItem = {
    kind: 'message',
    role: 'user',
    blocks: [{ type: 'text', text: 'hi' }],
    ...(typedBy ? { typedBy } : {})
  }
  const plan = await context.plan(sessionId, hi, undefined)
  return plan?.text ?? ''
}

it("tells a teammate's turn who asks, and lists each person only their own items", async () => {
  const teammate = await turnText(TEAMMATE_CHAT)
  expect(teammate).toContain('"Kim"')
  expect(teammate).toContain('not your owner')
  expect(teammate).toContain('Teammate report draft')
  for (const owners of ['Owner invite delay', 'Owner debugging chat']) {
    expect(teammate).not.toContain(owners)
  }

  const owner = await turnText(OWNER_CHAT)
  expect(owner).toContain('Owner invite delay')
  expect(owner).toContain('Owner debugging chat')
  expect(owner).not.toContain('Teammate report draft')
  expect(owner).not.toContain('not your owner')
})

// An invited person with no linked Orca account is a guest: not a teammate, and not the owner.
it.each([
  { who: 'a Feishu/Lark guest', source: 'lark', role: 'member', hearsOwnerChats: false },
  { who: 'a Slack guest', source: 'slack', role: 'member', hearsOwnerChats: false },
  { who: 'a Discord guest', source: 'discord', role: 'member', hearsOwnerChats: false },
  { who: 'a Telegram guest', source: 'telegram', role: 'member', hearsOwnerChats: false },
  { who: 'a GitHub guest', source: 'github', role: 'member', hearsOwnerChats: false },
  { who: 'the owner on Slack', source: 'slack', role: 'owner', hearsOwnerChats: true },
  {
    who: 'a linked Slack teammate',
    source: 'slack',
    role: 'member',
    viaAccount: 'acct-2',
    hearsOwnerChats: false
  }
] as const)("$who hears the owner's other chats: $hearsOwnerChats", async (row) => {
  const chat = '33333333-3333-4333-8333-333333333333'
  const viaAccount = 'viaAccount' in row ? row.viaAccount : undefined
  db.recordBotConversationActsFor(chat, {
    actsFor: [
      {
        kind: 'person',
        source: row.source,
        userId: 'user-maya',
        name: 'Maya',
        workspaceId: 'workspace-1',
        role: row.role,
        placeKind: 'channel',
        ...(viaAccount ? { viaAccount } : {})
      }
    ]
  })
  const text = await turnText(chat)
  expect(text.includes('Owner debugging chat')).toBe(row.hearsOwnerChats)
  expect(text.includes('Owner reply')).toBe(row.hearsOwnerChats)
  expect(text.includes('a teammate your owner shared you with')).toBe(viaAccount !== undefined)
})

it('isolates Topic Lane activeWork items and workers without affecting Home Chat', async () => {
  const LANE_A_CHAT = '44444444-4444-4444-8444-444444444444'
  const LANE_B_CHAT = '55555555-5555-4555-8555-555555555555'
  for (const chatId of [LANE_A_CHAT, LANE_B_CHAT]) {
    db.recordBotConversationActsFor(chatId, { actsFor: [...OWNER_ACTS_FOR] })
  }
  const addLaneItem = (chatId: string, laneId: string, title: string) =>
    items.add(
      {
        ownerBotId: BOT,
        chatId,
        laneId,
        source: { kind: 'home', title: null },
        actsForAccounts: null,
        title,
        status: 'working',
        links: []
      },
      { kind: 'bot', botId: BOT, chatId }
    )
  addLaneItem(LANE_A_CHAT, 'lane-a', 'Lane A task')
  addLaneItem(LANE_B_CHAT, 'lane-b', 'Lane B initial')

  const laneRows: BotWorkRow[] = [
    {
      rowId: 'r-a',
      generation: 1,
      botId: BOT,
      address: { source: 'chat', externalId: LANE_A_CHAT },
      taskId: 't-a',
      dispatchId: 'd-a',
      host: 'local',
      current: true,
      askedInApp: true,
      createdAt: 1,
      closedAt: null,
      closeReason: null
    },
    {
      rowId: 'r-b',
      generation: 1,
      botId: BOT,
      address: { source: 'chat', externalId: LANE_B_CHAT },
      taskId: 't-b',
      dispatchId: 'd-b',
      host: 'local',
      current: true,
      askedInApp: true,
      createdAt: 2,
      closedAt: null,
      closeReason: null
    }
  ]
  const workerMap = new Map<string, BotWorkWorker | null>([
    [
      'd-a',
      {
        dispatchId: 'd-a',
        taskId: 't-a',
        title: 'Worker A',
        agent: 'claude',
        state: 'working',
        stopped: false,
        startFailed: false,
        host: 'local',
        hostName: null,
        worktreeId: null,
        startedAt: NOW,
        settledAt: null
      }
    ],
    [
      'd-b',
      {
        dispatchId: 'd-b',
        taskId: 't-b',
        title: 'Worker B',
        agent: 'claude',
        state: 'working',
        stopped: false,
        startFailed: false,
        host: 'local',
        hostName: null,
        worktreeId: null,
        startedAt: NOW,
        settledAt: null
      }
    ]
  ])
  const workRecord = new BotWorkRecord({
    store: () =>
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: listActive reads liveRows and isOpenBatch only.
      ({
        liveRows: async () => laneRows,
        isOpenBatch: async (rows: readonly BotWorkRow[]) => rows.map(() => true)
      }) as never,
    workers: async (ids) => new Map(ids.map((id) => [id, workerMap.get(id) ?? null])),
    workspaces: () => async () => null,
    conversationTitle: () => null,
    turnAddress: async () => null
  })
  const laneStore: BotLaneStore = {
    lanes: [
      {
        id: 'lane-home',
        botId: BOT,
        homeOf: 'owner',
        slug: 'home',
        name: 'Home',
        purpose: '',
        charterRevision: 1,
        currentChatId: OWNER_CHAT,
        state: 'active',
        sortOrder: 0,
        version: 1,
        createdAt: 1,
        updatedAt: 1
      },
      {
        id: 'lane-a',
        botId: BOT,
        homeOf: 'owner',
        slug: 'alpha',
        name: 'Alpha',
        purpose: '',
        charterRevision: 1,
        currentChatId: LANE_A_CHAT,
        state: 'active',
        sortOrder: 1,
        version: 1,
        createdAt: 1,
        updatedAt: 1
      },
      {
        id: 'lane-b',
        botId: BOT,
        homeOf: 'owner',
        slug: 'beta',
        name: 'Beta',
        purpose: '',
        charterRevision: 1,
        currentChatId: LANE_B_CHAT,
        state: 'active',
        sortOrder: 2,
        version: 1,
        createdAt: 1,
        updatedAt: 1
      }
    ],
    memberships: [
      { laneId: 'lane-home', chatId: OWNER_CHAT, generation: 1, status: 'current', startedAt: 1 },
      { laneId: 'lane-a', chatId: LANE_A_CHAT, generation: 1, status: 'current', startedAt: 1 },
      { laneId: 'lane-b', chatId: LANE_B_CHAT, generation: 1, status: 'current', startedAt: 1 }
    ]
  }
  const laneRuntime = () =>
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: readBotActiveWork reads only these members.
    ({
      botItems: {
        store: () => ({
          list: async (query: Parameters<BotItemsStore['list']>[0]) => items.list(query)
        }),
        views: async (records: BotItemRecord[]) =>
          records.map((record) => ({
            ...record,
            links: [],
            wait: null,
            chat: { id: record.chatId }
          }))
      },
      botWork: workRecord,
      requireStore: () => ({ getBotLanes: () => laneStore })
    }) as never
  const notes = createBotTurnNotes({
    audience: createBotTurnAudience({
      getOrchestrationDb: () => db,
      getExistingOrchestrationDb: () => db,
      listAutomationRuns: () => [],
      showAutomation: () => {
        throw new Error('none')
      },
      lookAround: { botOfLook: () => null, botOfTidyUp: () => null }
    }),
    agent: () => 'claude',
    isTopicLane: (id) => id === LANE_A_CHAT || id === LANE_B_CHAT,
    recentChats: async () => null,
    activeWork: (botId, scope, turn) => readBotActiveWork(laneRuntime(), botId, scope, turn),
    bot: () => ({ shares: [] }),
    routeIdleItems: () => (chatId) => chatId
  })
  const context = createBotTurnContext(
    localBotHomeFilesystem,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    notes.recentChats,
    notes.turnNote
  )
  for (const id of [LANE_A_CHAT, LANE_B_CHAT, OWNER_CHAT]) {
    context.launched(
      id,
      BOT,
      directory,
      { soul: '# Bot\n', memory: '# Memory\n' },
      true,
      { block: '', name: 'Bot', delivered: true, rebuilt: false, recorded: null },
      false
    )
  }
  const hi: AgentJournalMessageItem = {
    kind: 'message',
    role: 'user',
    blocks: [{ type: 'text', text: 'status' }]
  }
  const laneAFirst = await context.plan(LANE_A_CHAT, hi, undefined)
  expect(laneAFirst?.text).toContain('Lane A task')
  expect(laneAFirst?.text).toContain('Worker A')
  expect(laneAFirst?.text).not.toContain('Lane B initial')
  expect(laneAFirst?.text).not.toContain('Worker B')
  laneAFirst?.given({ instructionsRecorded: true })

  // Mutate Lane B; Lane A must not resend activeWork or see Lane B data.
  addLaneItem(LANE_B_CHAT, 'lane-b', 'Lane B added')
  const laneASecond = await context.plan(LANE_A_CHAT, hi, undefined)
  expect(laneASecond?.text ?? '').not.toContain('Lane A task')
  expect(laneASecond?.text ?? '').not.toContain('Lane B')
  expect(laneASecond?.text ?? '').not.toContain('Worker B')

  // Home Chat still sees global work across lanes.
  const home = await context.plan(OWNER_CHAT, hi, undefined)
  expect(home?.text).toContain('Lane A task')
  expect(home?.text).toContain('Lane B initial')
  expect(home?.text).toContain('Worker A')
  expect(home?.text).toContain('Worker B')
})

it('normalizes post-/clear laneChatIds in listActive and separates scopeKey by laneChatIds', async () => {
  const ROOT_CHAT = '66666666-6666-4666-8666-666666666666'
  const CHILD_CHAT = '77777777-7777-4777-8777-777777777777'
  const OTHER_CHAT = '88888888-8888-4888-8888-888888888888'
  const rows: BotWorkRow[] = [
    {
      rowId: 'r-root',
      generation: 1,
      botId: BOT,
      address: { source: 'chat', externalId: ROOT_CHAT },
      taskId: 't-root',
      dispatchId: 'd-root',
      host: 'local',
      current: true,
      askedInApp: true,
      createdAt: 1,
      closedAt: null,
      closeReason: null
    },
    {
      rowId: 'r-other',
      generation: 1,
      botId: BOT,
      address: { source: 'chat', externalId: OTHER_CHAT },
      taskId: 't-other',
      dispatchId: 'd-other',
      host: 'local',
      current: true,
      askedInApp: true,
      createdAt: 2,
      closedAt: null,
      closeReason: null
    }
  ]
  const workers = new Map<string, BotWorkWorker | null>([
    [
      'd-root',
      {
        dispatchId: 'd-root',
        taskId: 't-root',
        title: 'Root worker',
        agent: 'claude',
        state: 'working',
        stopped: false,
        startFailed: false,
        host: 'local',
        hostName: null,
        worktreeId: null,
        startedAt: NOW,
        settledAt: null
      }
    ],
    [
      'd-other',
      {
        dispatchId: 'd-other',
        taskId: 't-other',
        title: 'Other worker',
        agent: 'claude',
        state: 'working',
        stopped: false,
        startFailed: false,
        host: 'local',
        hostName: null,
        worktreeId: null,
        startedAt: NOW,
        settledAt: null
      }
    ]
  ])
  const workRecord = new BotWorkRecord({
    store: () =>
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: listActive reads liveRows and isOpenBatch only.
      ({
        liveRows: async () => rows,
        isOpenBatch: async (list: readonly BotWorkRow[]) => list.map(() => true)
      }) as never,
    workers: async (ids) => new Map(ids.map((id) => [id, workers.get(id) ?? null])),
    workspaces: () => async () => null,
    conversationTitle: () => null,
    turnAddress: async () => null
  })
  const prevHost = getStructuredAgentSessionHost()
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: canonicalOrcaSessionId reads only deps.store.latestClearedFrom.
  setStructuredAgentSessionHost({
    deps: {
      store: {
        getConversation: () => null,
        listConversations: () => [],
        getVisibleSessionTabIndex: () => 0,
        latestClearedFrom: (id: string) => (id === CHILD_CHAT ? ROOT_CHAT : null)
      }
    }
  } as never)
  try {
    const matched = await workRecord.listActive(BOT, new Set([CHILD_CHAT]))
    expect(matched.map((entry) => entry.dispatchId)).toEqual(['d-root'])

    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: readBotActiveWork reads only botItems and botWork here.
    const rt = {
      botItems: {
        store: () => ({ list: async () => ({ items: [], counts: {} }) }),
        views: async () => []
      },
      botWork: workRecord
    } as never
    const first = await readBotActiveWork(rt, BOT, {
      items: { kind: 'everyone' },
      workers: true,
      laneId: 'lane-shared',
      laneChatIds: [CHILD_CHAT]
    })
    const second = await readBotActiveWork(rt, BOT, {
      items: { kind: 'everyone' },
      workers: true,
      laneId: 'lane-shared',
      laneChatIds: [OTHER_CHAT]
    })
    expect(first.text).toContain('Root worker')
    expect(first.text).not.toContain('Other worker')
    expect(second.text).toContain('Other worker')
    expect(second.text).not.toContain('Root worker')
  } finally {
    setStructuredAgentSessionHost(prevHost)
  }
})
