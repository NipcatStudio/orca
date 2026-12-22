import { BOT_WORK_CHOICE_DEFAULTS } from '#shared/bots/settings/bot-work-choices'
import { botItemViewsFromRows, ownerShowBotItem } from './items/bot-item-views'
import type { BotItemRecord } from './items/bot-items-schema'
import { eventViewOf } from './items/bot-items-rows'
import { onTestFinished } from 'vitest'
import { BotItemsStore } from './items/bot-items-store'
import { BotItemWriteRevisions } from './items/bot-item-write-revisions'
import { BotItemLinkJoin } from './items/bot-items-link-join'
import { memoryBotItemsRemote } from '../runtime/rpc/methods/orchestration/messaging/bot-recipient.test-fixture'
import { DESKTOP_RPC_CALLER } from '../runtime/rpc/callers/rpc-caller-identity'
import { makeTestBot } from '#shared/bots/core/bot.test-fixture'
import { folderWorkspaceKey } from '#shared/workspace/identity/workspace-scope'
import { agentSessionConversationView } from '#shared/agent-session/lifecycle/leases/agent-session-conversation-view'
import { agentSessionRecordFixture } from '../native-chat/testing/agent-session-record-test-fixture'
import { setStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import {
  emptyBotLanes,
  replaceBotLane
} from '../persistence/loading-store/bot-state/bot-lane-state'
import { laneFixture } from './bot-lane.test-fixture'
import { createChatOrcaSessionIdResolver } from '../runtime/orchestration/addressing/session-lineage/canonical-orca-session-id'

export const FIRST = '00000000-0000-4000-8000-000000000005'
export const HOME = '00000000-0000-4000-8000-000000000001'
export const OLD = '00000000-0000-4000-8000-000000000002'
export const NEW = '00000000-0000-4000-8000-000000000003'
export const CLEAR = '00000000-0000-4000-8000-000000000004'

type RoutingRuntime = OrcaRuntimeService & { linkStore: () => null }

export function routingFixture(files?: { items: string; inbox: string }) {
  const wait = { id: 'auto_1', name: 'Watch', enabled: false, on: [] }
  const items = BotItemsStore.open(files?.items ?? ':memory:')
  const memory = memoryBotItemsRemote(items)
  const itemWrites = new BotItemWriteRevisions()
  const remote = {
    ...memory,
    ownerMoveLane: (...args: Parameters<typeof memory.ownerMoveLane>) => {
      itemWrites.sent('ownerMoveLane', args)
      return memory.ownerMoveLane(...args)
    }
  }
  const db = new OrchestrationDb(files?.inbox ?? ':memory:')
  const bot = makeTestBot({
    id: 'bot-1',
    agent: 'claude',
    chatSessionId: HOME,
    chatAgent: 'claude'
  })
  const record = (id: string) =>
    agentSessionConversationView(
      agentSessionRecordFixture({
        sessionId: id,
        location: { workspaceId: folderWorkspaceKey(bot.folderWorkspaceId) }
      })
    )
  const records = [record(HOME), record(OLD), record(NEW), record(CLEAR), record(FIRST)]
  records[2] = {
    ...records[2]!,
    conversationCommand: {
      command: 'clear',
      phase: 'committed',
      state: 'completed',
      operationId: 'clear-1',
      callerKey: 'owner',
      replacementSessionId: CLEAR
    }
  }
  const store = {
    getConversation: (id: string) => records.find((entry) => entry.sessionId === id) ?? null,
    listConversations: () => records,
    isSessionTabRetired: (id: string) => id === OLD,
    isSessionTabVisible: (id: string) => id !== OLD
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the routing seam reads only conversation records and visibility.
  const host = { deps: { store } } as unknown as StructuredAgentSessionHost
  setStructuredAgentSessionHost(host)
  let state = replaceBotLane(emptyBotLanes(), laneFixture({ currentChatId: OLD }))
  state = replaceBotLane(state, laneFixture({ currentChatId: NEW, version: 2 }))
  state = replaceBotLane(state, laneFixture({ id: 'home', slug: 'home', currentChatId: HOME }))
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: actual SQLite and lineage resolver, with only host lifecycle unavailable in this read-only routing test.
  const runtime = {
    parts: {
      browser: {
        browserRpcRouting: {
          routeToClientPages: async () => ({ handled: false }),
          routeToDesktopBridge: async () => ({ handled: false })
        }
      },
      chats: { hasPublishedStructuredAgentSessionTab: () => true },
      tabClose: { canSaveMainLayout: () => false },
      host: {
        getRuntimeId: () => 'isolated',
        getAgentStatusSnapshotFn: null,
        pairedDeviceAccount: (id: string) => ({ id }),
        requireStore: () => ({ getBotLanes: () => state })
      },
      bots: {
        getConnectorCloud: () => ({ signedInAccount: () => 'host' }),
        records: {
          list: () => [bot],
          assertEnabled: () => {},
          workChoices: () => BOT_WORK_CHOICE_DEFAULTS
        },
        botItems: {
          store: () => remote,
          openedStore: () => remote,
          itemWrites,
          views: async (records: BotItemRecord[]) =>
            botItemViewsFromRows(
              {
                join,
                bots: () => [bot],
                owningChat: () => ({ kind: 'chat', id: OLD, title: 'Original' }),
                lane: (id) => state.lanes.find((lane) => lane.id === id) ?? null
              },
              records,
              items.viewRows(
                records.map((row) => row.uid),
                true
              ),
              false
            ),
          ownerShow: (query: Parameters<typeof ownerShowBotItem>[2]) =>
            ownerShowBotItem(
              {
                join,
                bots: () => [bot],
                owningChat: () => ({ kind: 'chat', id: OLD, title: 'Original' }),
                lane: (id) => state.lanes.find((lane) => lane.id === id) ?? null
              },
              remote,
              query
            ),
          events: async (uid: string, after: number, limit: number) =>
            items.events(uid, after, limit).map(eventViewOf),
          eventsBefore: async (uid: string, before: number, limit: number) =>
            items.eventsBefore(uid, before, limit).map(eventViewOf),
          changed: () => {},
          get join(): BotItemLinkJoin {
            return join
          },
          chatRootOf: (id: string) => createChatOrcaSessionIdResolver()(id)
        },
        lookAround: { botOfLook: () => null, botOfTidyUp: () => null }
      },
      orchestration: {
        getExistingOrchestrationDb: () => db,
        getOrchestrationDb: () => db,
        getOrchestrationFleetAgentStatusSnapshot: () => []
      },
      chatHost: {
        ensureStructuredAgentSessionHost: async () => host
      },
      mail: {
        notifyMessageArrived: () => {}
      }
    },
    linkStore: () => null,
    listAutomationRuns: () => [],
    showManagedTerminalWorkspace: async () => null,
    showAutomation: () => {
      throw new Error('gone')
    }
  } as unknown as RoutingRuntime
  const join = new BotItemLinkJoin(
    runtime as unknown as ConstructorParameters<typeof BotItemLinkJoin>[0],
    () => ({ pr: {}, issue: {} }),
    () => [wait]
  )
  db.workerStatusListener = (id, change) =>
    join.workersWritten(id ? [id] : [], change === 'deleted')
  onTestFinished(() => {
    setStructuredAgentSessionHost(null)
    db.close()
    items.dispose()
  })
  const context = { runtime, caller: DESKTOP_RPC_CALLER }
  const add = (
    status: 'planned' | 'working' = 'planned',
    actsForAccounts: string[] | null = null,
    dispatch?: string
  ) =>
    items.add(
      {
        ownerBotId: bot.id,
        chatId: OLD,
        title: 'Work',
        source: { kind: 'chat', title: 'Original' },
        status,
        actsForAccounts,
        links:
          dispatch === wait.id
            ? [{ kind: 'automation', ref: wait.id }]
            : dispatch
              ? [{ kind: 'dispatch', ref: dispatch }]
              : []
      },
      { kind: 'bot', botId: bot.id, chatId: OLD }
    ).uid
  const put = (lane: ReturnType<typeof laneFixture>) => {
    state = replaceBotLane(state, lane)
  }
  return {
    runtime,
    wait,
    remote,
    db,
    items,
    bot,
    context,
    add,
    put,
    get state() {
      return state
    }
  }
}

export const tools = { botId: 'bot-1', laneId: 'lane-1', laneVersion: 2 }
export const home = { botId: 'bot-1', laneId: 'home', laneVersion: 1 }
export const request = (item: string) =>
  ({ ...tools, action: 'move', item, fromLaneId: null, expectedVersion: 1 }) as const
