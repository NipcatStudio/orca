import { afterEach, expect, it } from 'vitest'
import { makeTestBot } from '../../shared/bots/bot.test-fixture'
import { folderWorkspaceKey } from '../../shared/workspace/identity/workspace-scope'
import { agentSessionConversationView } from '../../shared/agent-session/lifecycle/leases/agent-session-conversation-view'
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
import { botLaneView, laneOfChat } from './bot-lanes'
import { laneMailTarget, namedLaneMailTarget, laneMailStillCurrent } from './bot-lane-mail'
import { createChatOrcaSessionIdResolver } from '../runtime/orchestration/addressing/session-lineage/canonical-orca-session-id'

const HOME = '00000000-0000-4000-8000-000000000001'
const OLD = '00000000-0000-4000-8000-000000000002'
const NEW = '00000000-0000-4000-8000-000000000003'
const CLEAR = '00000000-0000-4000-8000-000000000004'
afterEach(() => setStructuredAgentSessionHost(null))

it('routes historical lane mail to its current lineage and archived mail to Home with provenance', async () => {
  const db = new OrchestrationDb(':memory:')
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
  const records = [record(HOME), record(OLD), record(NEW), record(CLEAR)]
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
    requireStore: () => ({ getBotLanes: () => state }),
    getOrchestrationDb: () => db,
    ensureStructuredAgentSessionHost: async () => host,
    bots: { list: () => [bot] },
    botItems: { chatRootOf: (id: string) => createChatOrcaSessionIdResolver()(id) },
    lookAround: { botOfLook: () => null, botOfTidyUp: () => null },
    listAutomationRuns: () => [],
    showAutomation: () => {
      throw new Error('gone')
    }
  } as unknown as OrcaRuntimeService
  try {
    expect(laneOfChat(runtime, CLEAR)?.id).toBe('lane-1')
    expect(botLaneView(runtime, bot, state.lanes[0]!).currentSessionId).toBe(CLEAR)
    const target = await laneMailTarget(runtime, bot, 'lane-1', null)
    expect(target.sessionId).toBe(CLEAR)
    expect(laneMailStillCurrent(runtime, bot, target)).toBe(true)
    await expect(laneMailTarget(runtime, bot, 'lane-1', ['other'])).rejects.toThrow(
      'lane_access_denied'
    )
    state = replaceBotLane(state, { ...state.lanes[0]!, version: 3, state: 'archived' })
    expect(laneMailStillCurrent(runtime, bot, target)).toBe(false)
    await expect(namedLaneMailTarget(runtime, bot, 'owner', 'tools', false)).rejects.toThrow(
      'lane_archived'
    )
    const archived = await laneMailTarget(runtime, bot, 'lane-1', null)
    expect(archived.sessionId).toBe(HOME)
    expect(archived.archivedNote).toContain('Tools / tools is archived')
    await expect(namedLaneMailTarget(runtime, bot, 'owner', 'unknown', false)).rejects.toThrow(
      'lane_not_found'
    )
    state = replaceBotLane(state, laneFixture({ id: 'empty', slug: 'empty', currentChatId: null }))
    await expect(namedLaneMailTarget(runtime, bot, 'owner', 'empty', false)).rejects.toThrow(
      'lane_session_unavailable'
    )
    expect(state.memberships.filter((entry) => entry.laneId === 'empty')).toEqual([])
  } finally {
    db.close()
  }
})
