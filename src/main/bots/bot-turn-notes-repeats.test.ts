// End-to-end checks for the two turn-note repeat fixes:
// 1. Worker-report turns do not advance the unanswered-question 5-turn counter (person turns do).
// 2. Idle-item notes persist across a simulated Orca restart in botContextKeys.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import {
  AGENT_JOURNAL_THREAD_SCOPE,
  type AgentJournalMessageItem
} from '../../shared/agent-session/journal/agent-session-journal-types'
import { OWNER_ACTS_FOR } from '../../shared/bots/bot-acts-for'
import { agentSessionMessagePayload } from '../../shared/agent-session/requests/structured-agent-session-send-mutation'
import { folderWorkspaceKey } from '../../shared/workspace/identity/workspace-scope'
import {
  HOST_TEST_LOCATION,
  HOST_TEST_NOW,
  HOST_TEST_SESSION as SESSION,
  HOST_TEST_THREAD as THREAD,
  hostTestOperationId
} from '../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import {
  createQueuedMessageTestRig,
  QUEUED_RIG_CALLER,
  type QueuedMessageTestRig
} from '../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'
import { eventually } from '../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig-provider.test-fixture'
import { writeStructuredAgentSessionOrcaNote } from '../native-chat/agent-session-wire/structured-agent-session-orca-note'
import { subscribeTurnContextFeeds } from '../runtime/agent-session/installation/structured-agent-session-turn-context-feeds'
import { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import { readBotActiveWork } from './bot-active-work-read'
import { localBotHomeFilesystem } from './bot-home'
import { botItemViewsFromRows } from './bot-item-views'
import { BotItemLinkJoin } from './bot-items-link-join'
import type { BotItemRecord } from './bot-items-schema'
import { BotItemsStore } from './bot-items-store'
import { botSessionInstructions } from './bot-session-instructions'
import { createBotTurnAudience } from './bot-turn-audience'
import { createBotTurnContext } from './bot-turn-context'
import { createBotTurnNotes } from './bot-turn-notes'
import { unansweredQuestionNoteText } from './bot-unanswered-question-note'

const HOME_ID = 'pip-home'
const BOT_ID = 'bot-pip'
const BOT_ACTOR = { kind: 'bot' as const, botId: BOT_ID, chatId: SESSION }

let rig: QueuedMessageTestRig | undefined
let db: OrchestrationDb | undefined
let items: BotItemsStore | undefined

afterEach(async () => {
  items?.dispose()
  items = undefined
  db?.close()
  db = undefined
  await rig?.dispose()
  rig = undefined
})

const sentText = (message: AgentJournalMessageItem): string =>
  message.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('\n')

const personMsg = (text: string): AgentJournalMessageItem => ({
  kind: 'message',
  role: 'user',
  blocks: [{ type: 'text', text }]
})

const workerReportMsg = (text: string): AgentJournalMessageItem => ({
  kind: 'message',
  role: 'user',
  blocks: [{ type: 'text', text }],
  from: {
    kind: 'agent',
    senders: [
      {
        party: { address: 'worker-1', terminalHandle: null, orcaSessionId: null },
        name: 'Worker'
      }
    ],
    orchestration: null
  }
})

async function setupWiredChat() {
  const bot = {
    id: BOT_ID,
    name: 'Pip',
    agent: 'claude' as const,
    folderWorkspaceId: HOME_ID,
    chatSessionId: SESSION,
    shares: []
  }
  let homeDir = ''
  let turnSeq = 0
  let now = HOST_TEST_NOW
  const location = {
    ...HOST_TEST_LOCATION,
    workspaceId: folderWorkspaceKey(HOME_ID),
    workspaceKind: 'folder' as const
  }

  const makeTurnContext = () => {
    const join = new BotItemLinkJoin(
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only getOrchestrationDb is read when joining empty links.
      { getOrchestrationDb: () => db! } as never,
      () => ({ pr: {}, issue: {} }),
      () => []
    )
    const runtime = () =>
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: readBotActiveWork reads only botItems and botWork.
      ({
        botItems: {
          store: () => ({
            list: async (query: Parameters<BotItemsStore['list']>[0]) => items!.list(query)
          }),
          views: async (records: BotItemRecord[]) =>
            botItemViewsFromRows(
              {
                join,
                bots: () => [],
                owningChat: (item) => ({
                  id: item.chatId,
                  kind: item.source.kind,
                  title: item.source.title
                })
              },
              records,
              items!.viewRows(records.map((r) => r.uid)),
              false
            )
        },
        botWork: { listActive: async () => [] }
      }) as never
    const notes = createBotTurnNotes({
      audience: createBotTurnAudience({
        getOrchestrationDb: () => db!,
        getExistingOrchestrationDb: () => db!,
        listAutomationRuns: () => [],
        showAutomation: () => {
          throw new Error('none')
        },
        lookAround: { botOfLook: () => null, botOfTidyUp: () => null }
      }),
      agent: () => 'claude',
      recentChats: async () => null,
      activeWork: (botId, scope, turn) => readBotActiveWork(runtime(), botId, scope, turn),
      bot: () => bot,
      routeIdleItems: () => (chatId) => chatId
    })
    return createBotTurnContext(
      localBotHomeFilesystem,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      notes.recentChats,
      notes.turnNote
    )
  }

  let turnContext!: ReturnType<typeof createBotTurnContext>

  const launchedOnAcquire = async () => {
    if (!homeDir) {
      return
    }
    const record = rig?.store.getRecord(SESSION)
    await botSessionInstructions(
      turnContext,
      [bot],
      record
        ? { ...record, instructionsEachStart: false }
        : {
            sessionId: SESSION,
            provider: 'claude',
            location,
            providerHandleChain: [],
            instructionsEachStart: false
          },
      homeDir
    )
  }

  const wiredTurnContext = {
    plan: (...args: Parameters<typeof turnContext.plan>) => turnContext.plan(...args),
    launchUpdate: (...args: Parameters<NonNullable<typeof turnContext.launchUpdate>>) =>
      turnContext.launchUpdate?.(...args) ?? Promise.resolve(null),
    launchedInstructions: (id: string) => turnContext.launchedInstructions?.(id) ?? null,
    compacted: (id: string) => turnContext.compacted?.(id),
    compactionGeneration: (id: string) => turnContext.compactionGeneration?.(id) ?? 0,
    handedOver: (id: string, msg: AgentJournalMessageItem) => turnContext.handedOver?.(id, msg),
    turnEnded: (...args: Parameters<NonNullable<typeof turnContext.turnEnded>>) =>
      turnContext.turnEnded?.(...args),
    turnReplied: (...args: Parameters<NonNullable<typeof turnContext.turnReplied>>) =>
      turnContext.turnReplied?.(...args)
  }

  const wireFeeds = () =>
    subscribeTurnContextFeeds(
      rig!.host,
      wiredTurnContext,
      (sessionId, clientMessageId, body) =>
        writeStructuredAgentSessionOrcaNote(rig!.host, sessionId, clientMessageId, body),
      (sessionId, keys) =>
        void rig!.store.updateRecord(sessionId, { kind: 'bot-context-keys', keys }).catch(() => {})
    )

  rig = await createQueuedMessageTestRig({
    agent: 'claude',
    restartable: true,
    linksOnOpen: true,
    now: () => now,
    location,
    attach: { providerHandle: undefined },
    beforeAttach: (_host, root) => {
      homeDir = join(root, 'pip-home')
      mkdirSync(homeDir, { recursive: true })
      writeFileSync(join(homeDir, 'SOUL.md'), '# Pip\n')
      writeFileSync(join(homeDir, 'MEMORY.md'), '# Memory\n')
      db = new OrchestrationDb(join(root, 'orchestration.db'))
      db.recordBotConversationActsFor(SESSION, { actsFor: [...OWNER_ACTS_FOR] })
      items = BotItemsStore.open(join(root, 'bot-items.sqlite'))
      turnContext = makeTurnContext()
    },
    hostDeps: { turnContext: wiredTurnContext },
    wrapAdapter: (scripted) => ({
      ...scripted,
      acquire: async (input) => {
        await launchedOnAcquire()
        return scripted.acquire(input)
      }
    })
  })
  wireFeeds()

  const sendAndComplete = async (
    body: AgentJournalMessageItem,
    { internal = false }: { internal?: boolean } = {}
  ): Promise<string> => {
    const beforeDispatches = rig!.dispatch.mock.calls.length
    turnSeq += 1
    now += 1_000
    const sendId = hostTestOperationId()
    const fence = rig!.store.getRecord(SESSION)!.lease.runtimeFence
    const fields = { body: agentSessionMessagePayload(body) }
    const env = rig!.envelope(fields, 'agentSession.send', sendId)
    const sent = await rig!.host.send(QUEUED_RIG_CALLER, {
      envelope: { ...env, expectedRuntimeFence: fence },
      body,
      ...(internal ? {} : { userSend: true as const })
    })
    if (!sent.ok) {
      throw new Error(`send refused: ${JSON.stringify(sent)}`)
    }
    await eventually(() => expect(rig!.dispatch.mock.calls.length).toBe(beforeDispatches + 1))
    const dispatched = rig!.dispatch.mock.calls.at(-1)?.[0]
    const turnId = `turn-${turnSeq}`
    await rig!.settleAccepted(sendId, turnId)
    rig!
      .providerEvents()
      .appendItem(
        { provider: 'claude', sessionId: THREAD, uuid: `${turnId}-open` },
        { kind: 'turn', turnId, state: 'running', userItemId: `orca:${sendId}` },
        { turnScope: AGENT_JOURNAL_THREAD_SCOPE }
      )
    rig!
      .providerEvents()
      .appendItem(
        { provider: 'claude', sessionId: THREAD, uuid: `${turnId}-reply` },
        { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: 'Done.' }] },
        { turnScope: AGENT_JOURNAL_THREAD_SCOPE }
      )
    rig!.providerEvents().appendItem(
      { provider: 'claude', sessionId: THREAD, uuid: `${turnId}-open` },
      {
        kind: 'turn',
        turnId,
        state: 'completed',
        outcome: 'success',
        userItemId: `orca:${sendId}`
      },
      { turnScope: AGENT_JOURNAL_THREAD_SCOPE }
    )
    rig!.providerEvents().publish()
    await rig!.host.flushStreamedEvents(SESSION)
    return dispatched ? sentText(dispatched.body) : ''
  }

  const restartOrca = async () => {
    await rig!.crashRestartHostFromDisk()
    turnContext = makeTurnContext()
    wireFeeds()
  }

  return { sendAndComplete, restartOrca, now: () => now }
}

it('retains authorized active work on topic lanes without reading sibling chats', async () => {
  const notes = createBotTurnNotes({
    audience: () => ({ kind: 'owner' }),
    agent: () => 'claude',
    bot: () => null,
    isTopicLane: () => true,
    recentChats: async () => ({ key: 'sibling', text: 'other chat' }),
    activeWork: async (_, scope) => ({
      key: 'working',
      text: scope.workers ? 'worker active' : 'no access'
    }),
    routeIdleItems: () => undefined
  })
  expect(await notes.recentChats('bot', 'topic')).toMatchObject({
    chats: undefined,
    work: { text: 'worker active' }
  })
})

it('suppresses the every-5-turn unanswered-question nudge across 10 person turns while keeping Needs you single-shot', async () => {
  const chat = await setupWiredChat()
  const { uid } = items!.add(
    {
      ownerBotId: BOT_ID,
      chatId: SESSION,
      source: { kind: 'home', title: null },
      title: 'Pick deploy window',
      status: 'working',
      links: []
    },
    BOT_ACTOR,
    chat.now()
  )
  items!.set(
    uid,
    {
      status: 'needs_you',
      ask: {
        questions: [
          { prompt: 'Tonight or tomorrow?', options: [{ label: 'Tonight' }, { label: 'Tomorrow' }] }
        ]
      }
    },
    BOT_ACTOR,
    chat.now()
  )
  const first = await chat.sendAndComplete(personMsg('Person 1'))
  expect(first).toContain('your items in Needs you from this chat')
  expect(first).toContain('#1 "Pick deploy window"')
  expect(first).toContain('Tonight or tomorrow?')
  expect(first).not.toContain(unansweredQuestionNoteText())
  // Turns 2..10 must neither repeat the Needs you reminder nor inject the periodic nudge.
  for (let i = 2; i <= 10; i += 1) {
    const text = await chat.sendAndComplete(personMsg(`Person ${i}`))
    expect(text).not.toContain(unansweredQuestionNoteText())
    expect(text).not.toContain('your items in Needs you from this chat')
  }
  expect(rig!.store.getRecord(SESSION)?.botContextKeys?.personTurns).toBeUndefined()
})

it('persists the idle-item note across a simulated Orca restart without repeating', async () => {
  const chat = await setupWiredChat()
  items!.add(
    {
      ownerBotId: BOT_ID,
      chatId: SESSION,
      source: { kind: 'home', title: null },
      title: 'Fix flaky deploy',
      status: 'working',
      links: []
    },
    BOT_ACTOR,
    chat.now()
  )

  expect(await chat.sendAndComplete(personMsg('Any update?'))).toContain('Item 1 is In progress')
  expect(
    await chat.sendAndComplete(workerReportMsg('Unrelated report'), { internal: true })
  ).not.toContain('Item 1 is In progress')

  await chat.restartOrca()
  expect(
    await chat.sendAndComplete(workerReportMsg('After restart report'), { internal: true })
  ).not.toContain('Item 1 is In progress')
})

it('keeps the unanswered-question nudge disabled across an Orca restart', async () => {
  const chat = await setupWiredChat()
  for (let i = 1; i <= 4; i += 1) {
    expect(await chat.sendAndComplete(personMsg(`Person ${i}`))).not.toContain(
      unansweredQuestionNoteText()
    )
  }

  await chat.restartOrca()

  expect(
    await chat.sendAndComplete(workerReportMsg('Mail after restart'), { internal: true })
  ).not.toContain(unansweredQuestionNoteText())

  for (let i = 5; i <= 10; i += 1) {
    expect(await chat.sendAndComplete(personMsg(`Person ${i}`))).not.toContain(
      unansweredQuestionNoteText()
    )
  }
  expect(rig!.store.getRecord(SESSION)?.botContextKeys?.personTurns).toBeUndefined()
})
