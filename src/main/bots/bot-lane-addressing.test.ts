import { afterEach, describe, expect, it } from 'vitest'
import { makeTestBot } from '#shared/bots/core/bot.test-fixture'
import { folderWorkspaceKey } from '#shared/workspace/identity/workspace-scope'
import { agentSessionConversationView } from '#shared/agent-session/lifecycle/leases/agent-session-conversation-view'
import { agentSessionRecordFixture } from '../native-chat/testing/agent-session-record-test-fixture'
import { setStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import { createChatOrcaSessionIdResolver } from '../runtime/orchestration/addressing/session-lineage/canonical-orca-session-id'
import {
  emptyBotLanes,
  replaceBotLane
} from '../persistence/loading-store/bot-state/bot-lane-state'
import { BotItemsStore } from './items/bot-items-store'
import { laneFixture } from './bot-lane.test-fixture'
import { SendParams } from '../runtime/rpc/methods/orchestration/messaging/send-params'
import { withPeerMailSend } from '../runtime/rpc/methods/orchestration/messaging/peer-mail-send'
import { routeBotMail } from '../runtime/rpc/methods/orchestration/messaging/bot-chat-address'
import { botLaneCallerHome } from '../runtime/rpc/methods/bot-lanes'
import { memoryBotItemsRemote } from '../runtime/rpc/methods/orchestration/messaging/bot-recipient.test-fixture'
import type { RpcContext } from '../runtime/rpc/core'
import { formatOrcaSessionAddress } from '#shared/agent-session/identity/orca-session-address'
import { testOrcaSessionId } from '#shared/agent-session/identity/orca-session-address-test-fixture'
import type { OrchestrationPartyIdentity } from '#shared/orchestration/mailbox/orchestration-party-identity'

const HOME = testOrcaSessionId('00000000-0000-4000-8000-000000000101')
const LANE_ROOT = testOrcaSessionId('00000000-0000-4000-8000-000000000102')
const LANE_CLEAR = testOrcaSessionId('00000000-0000-4000-8000-000000000103')
const OTHER_CHAT = testOrcaSessionId('00000000-0000-4000-8000-000000000104')

afterEach(() => setStructuredAgentSessionHost(null))

function partyOf(sessionId: string | null): OrchestrationPartyIdentity {
  return {
    address: sessionId ? formatOrcaSessionAddress(testOrcaSessionId(sessionId)) : 'cli',
    orcaSessionId: sessionId ? testOrcaSessionId(sessionId) : null,
    paneKey: null,
    terminalHandle: null
  }
}

describe('lane addressing, validation and cross-person boundaries', () => {
  it('enforces schema mutual exclusion and rejects cross-host --lane', async () => {
    expect(
      SendParams.safeParse({ to: 'bot:helper', lane: 'tools', chat: HOME, subject: 'x' }).success
    ).toBe(false)
    expect(
      SendParams.safeParse({ to: 'bot:helper', lane: 'tools', item: '1', subject: 'x' }).success
    ).toBe(false)
    expect(SendParams.safeParse({ to: 'run:run_1', lane: 'tools', subject: 'x' }).success).toBe(
      false
    )
    expect(SendParams.safeParse({ to: 'bot:helper', lane: 'tools', subject: 'x' }).success).toBe(
      true
    )

    const wrapped = withPeerMailSend(async () => 'sent')
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: cross-host guard rejects before reading RpcContext.
    const ctx = {} as RpcContext
    await expect(
      wrapped({ to: 'bot:helper', lane: 'tools', onClient: 'mac', subject: 'x' }, ctx)
    ).rejects.toMatchObject({ code: 'lane_cross_host_not_supported_yet' })
    await expect(
      wrapped({ to: 'bot:helper', lane: 'tools', on: 'mac', subject: 'x' }, ctx)
    ).rejects.toMatchObject({ code: 'lane_cross_host_not_supported_yet' })
  })

  it('resolves botLaneCallerHome from share scope, verified caller and local teammate chat', () => {
    const db = new OrchestrationDb(':memory:')
    const bot = makeTestBot({ id: 'bot-1' })
    try {
      db.botConversationActsFor.recordBotConversationActsFor(OTHER_CHAT, {
        actsFor: [
          {
            kind: 'person',
            source: 'orca',
            userId: 'teammate-a',
            workspaceId: null,
            role: 'member'
          }
        ]
      })
      db.botConversationActsFor.recordBotConversationActsFor(LANE_ROOT, {
        actsFor: [
          {
            kind: 'person',
            source: 'orca',
            userId: 'teammate-a',
            workspaceId: null,
            role: 'member'
          },
          {
            kind: 'person',
            source: 'orca',
            userId: 'teammate-b',
            workspaceId: null,
            role: 'member'
          }
        ]
      })
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only getOrchestrationDb is read by botLaneCallerHome.
      const runtime = {
        parts: {
          orchestration: {
            getExistingOrchestrationDb: () => db,
            getOrchestrationDb: () => db
          }
        }
      } as unknown as OrcaRuntimeService
      const baseCtx = { runtime } as RpcContext
      expect(botLaneCallerHome(baseCtx, bot)).toBe('owner')
      expect(botLaneCallerHome(baseCtx, bot, OTHER_CHAT)).toEqual({ accountId: 'teammate-a' })
      expect(() => botLaneCallerHome(baseCtx, bot, LANE_ROOT)).toThrow('lane_access_denied')
      expect(
        botLaneCallerHome(
          {
            ...baseCtx,
            callerScope: {
              kind: 'bot-share',
              accountId: 'teammate-c',
              botId: bot.id,
              shareId: 's1'
            }
          } as RpcContext,
          bot,
          HOME
        )
      ).toEqual({ accountId: 'teammate-c' })
    } finally {
      db.close()
    }
  })

  it('enforces post-resolution self-loop, no lazy create on status, and item lane isolation in routeBotMail', async () => {
    const db = new OrchestrationDb(':memory:')
    const items = BotItemsStore.open(':memory:')
    const bot = makeTestBot({
      id: 'bot-1',
      name: 'Helper',
      agent: 'claude',
      chatSessionId: HOME,
      chatAgent: 'claude'
    })
    const makeRecord = (id: string, workspaceId = folderWorkspaceKey(bot.folderWorkspaceId)) =>
      agentSessionConversationView(
        agentSessionRecordFixture({
          sessionId: id,
          location: { workspaceId }
        })
      )
    const records = [
      makeRecord(HOME),
      makeRecord(LANE_ROOT),
      makeRecord(LANE_CLEAR),
      makeRecord(OTHER_CHAT, folderWorkspaceKey('external'))
    ]
    records[1] = {
      ...records[1]!,
      conversationCommand: {
        command: 'clear',
        phase: 'committed',
        state: 'completed',
        operationId: 'clear-1',
        callerKey: 'owner',
        replacementSessionId: LANE_CLEAR
      }
    }
    const store = {
      getConversation: (id: string) => records.find((entry) => entry.sessionId === id) ?? null,
      getRecord: (id: string) => records.find((entry) => entry.sessionId === id) ?? null,
      listConversations: () => records,
      isSessionTabRetired: () => false,
      isSessionTabVisible: () => true
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: routing reads only session records and visibility.
    const host = { deps: { store } } as unknown as StructuredAgentSessionHost
    setStructuredAgentSessionHost(host)

    let laneState = replaceBotLane(
      emptyBotLanes(),
      laneFixture({ id: 'home', slug: 'home', name: 'Home', currentChatId: HOME })
    )
    laneState = replaceBotLane(
      laneState,
      laneFixture({ id: 'lane-tools', slug: 'tools', name: 'Tools', currentChatId: LANE_ROOT })
    )
    laneState = replaceBotLane(
      laneState,
      laneFixture({ id: 'lane-empty', slug: 'empty', name: 'Empty', currentChatId: null })
    )
    laneState = replaceBotLane(
      laneState,
      laneFixture({ id: 'lane-old', slug: 'retired', name: 'Retired', currentChatId: null })
    )
    laneState = replaceBotLane(laneState, {
      ...laneState.lanes.find((entry) => entry.id === 'lane-old')!,
      version: 2,
      state: 'archived'
    })

    const item = items.add(
      {
        ownerBotId: bot.id,
        chatId: LANE_ROOT,
        laneId: 'lane-tools',
        source: { kind: 'chat', title: 'Tools' },
        title: 'Lane task',
        status: 'working',
        links: []
      },
      { kind: 'bot', botId: bot.id, chatId: LANE_ROOT }
    )

    const itemNumber = items.get(item.uid)!.number

    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: real SQLite stores + lineage resolver for routeBotMail.
    const runtime = {
      parts: {
        chats: { hasPublishedStructuredAgentSessionTab: () => true },
        tabClose: { canSaveMainLayout: () => false },
        host: {
          requireStore: () => ({ getBotLanes: () => laneState })
        },
        orchestration: {
          getExistingOrchestrationDb: () => db,
          getOrchestrationDb: () => db
        },
        chatHost: {
          ensureStructuredAgentSessionHost: async () => host
        },
        bots: {
          records: { list: () => [bot], enabled: () => true },
          pairedBotRosters: { lastRead: () => [] },
          botItems: {
            store: () => memoryBotItemsRemote(items),
            chatRootOf: (id: string) => createChatOrcaSessionIdResolver()(id)
          },
          lookAround: { botOfLook: () => null, botOfTidyUp: () => null }
        }
      },
      listAutomationRuns: () => [],
      showAutomation: () => {
        throw new Error('gone')
      }
    } as unknown as OrcaRuntimeService

    const ownerContext = (sessionId?: string) =>
      ({
        runtime,
        orchestrationCaller: sessionId
          ? {
              kind: 'session',
              sessionId,
              address: formatOrcaSessionAddress(testOrcaSessionId(sessionId)),
              paneKey: null
            }
          : undefined
      }) as unknown as Parameters<typeof routeBotMail>[0]

    try {
      // Cross-host and 3-way mutual exclusion inside routeBotMail.
      await expect(
        routeBotMail(ownerContext(), {
          to: 'bot:Helper',
          from: 'cli',
          sender: partyOf(null),
          routing: { run: undefined },
          params: { lane: 'tools', onClient: 'mac', type: 'handoff', subject: 'x' }
        })
      ).rejects.toMatchObject({ code: 'lane_cross_host_not_supported_yet' })
      await expect(
        routeBotMail(ownerContext(), {
          to: 'bot:Helper',
          from: 'cli',
          sender: partyOf(null),
          routing: { run: undefined },
          params: { lane: 'tools', on: 'mac', type: 'handoff', subject: 'x' }
        })
      ).rejects.toMatchObject({ code: 'lane_cross_host_not_supported_yet' })
      await expect(
        routeBotMail(ownerContext(), {
          to: 'bot:Helper',
          from: 'cli',
          sender: partyOf(null),
          routing: { run: undefined },
          params: { lane: 'tools', item: String(itemNumber), type: 'handoff', subject: 'x' }
        })
      ).rejects.toMatchObject({ code: 'invalid_argument' })

      // Post-resolution self-loop blocked even when caller is a /clear successor of the lane root.
      await expect(
        routeBotMail(ownerContext(LANE_CLEAR), {
          to: 'bot:Helper',
          from: formatOrcaSessionAddress(LANE_CLEAR),
          sender: partyOf(LANE_CLEAR),
          routing: { run: undefined },
          params: { lane: 'tools', type: 'handoff', subject: 'self' }
        })
      ).rejects.toThrow('A lane cannot mail its own current chat.')

      // --type status --lane never lazy-creates an empty lane's session.
      await expect(
        routeBotMail(ownerContext(OTHER_CHAT), {
          to: 'bot:Helper',
          from: formatOrcaSessionAddress(OTHER_CHAT),
          sender: partyOf(OTHER_CHAT),
          routing: { run: undefined },
          params: { lane: 'empty', type: 'status', subject: 'fyi' }
        })
      ).rejects.toThrow('lane_session_unavailable')
      expect(laneState.memberships.filter((entry) => entry.laneId === 'lane-empty')).toEqual([])

      // Unknown or archived slug never falls back to Home.
      await expect(
        routeBotMail(ownerContext(OTHER_CHAT), {
          to: 'bot:Helper',
          from: formatOrcaSessionAddress(OTHER_CHAT),
          sender: partyOf(OTHER_CHAT),
          routing: { run: undefined },
          params: { lane: 'retired', type: 'handoff', subject: 'work' }
        })
      ).rejects.toThrow('lane_archived')
      await expect(
        routeBotMail(ownerContext(OTHER_CHAT), {
          to: 'bot:Helper',
          from: formatOrcaSessionAddress(OTHER_CHAT),
          sender: partyOf(OTHER_CHAT),
          routing: { run: undefined },
          params: { lane: 'missing', type: 'handoff', subject: 'work' }
        })
      ).rejects.toThrow('lane_not_found')

      // Teammate share caller cannot address owner's item lane via --item <n>.
      await expect(
        routeBotMail(
          {
            runtime,
            callerScope: {
              kind: 'bot-share',
              accountId: 'teammate-a',
              botId: bot.id,
              shareId: 's1'
            }
          } as unknown as Parameters<typeof routeBotMail>[0],
          {
            to: 'bot:Helper',
            from: 'teammate',
            sender: partyOf(null),
            routing: { run: undefined },
            params: { item: String(itemNumber), type: 'question', subject: 'cross-person' }
          }
        )
      ).rejects.toThrow('lane_access_denied')

      // Owner's item on an archived lane falls back to Home with archived provenance note.
      const archivedItem = items.add(
        {
          ownerBotId: bot.id,
          chatId: LANE_ROOT,
          laneId: 'lane-old',
          source: { kind: 'chat', title: 'Retired' },
          title: 'Archived lane item',
          status: 'working',
          links: []
        },
        { kind: 'bot', botId: bot.id, chatId: LANE_ROOT }
      )
      const archivedItemNumber = items.get(archivedItem.uid)!.number
      // Worker of HOME sending an update on the archived item exercises ordinary-mail return from routeBotMail.
      const run = db.runs.createRun({
        objective: 'archived-item',
        coordinatorHandle: null,
        coordinatorPaneKey: null,
        coordinatorOrcaSessionId: HOME
      })
      const task = db.tasks.createTask({ runId: run.id, spec: 'check' })
      db.dispatches.createDispatchContext({
        taskId: task.id,
        assigneeHandle: formatOrcaSessionAddress(OTHER_CHAT),
        creator: { kind: 'session', orcaSessionId: HOME },
        maxDepth: 8
      })
      const archivedRoute = await routeBotMail(ownerContext(OTHER_CHAT), {
        to: 'bot:Helper',
        from: formatOrcaSessionAddress(OTHER_CHAT),
        sender: partyOf(OTHER_CHAT),
        routing: { run: undefined },
        params: {
          item: String(archivedItemNumber),
          type: 'question',
          subject: 'reply',
          body: 'Please check.'
        }
      })
      expect('to' in archivedRoute && archivedRoute.to).toBe(formatOrcaSessionAddress(HOME))
      expect('body' in archivedRoute && archivedRoute.body).toContain(
        'Original lane Retired / retired is archived; this reply was delivered to Home.'
      )
    } finally {
      items.dispose()
      db.close()
    }
  })
})
