import { describe, expect, it, vi } from 'vitest'
import { agentSessionConversationView } from '../../shared/agent-session/lifecycle/leases/agent-session-conversation-view'
import { makeTestBot } from '../../shared/bots/bot.test-fixture'
import { botLaneMatchesDefaults } from '../../shared/bots/bot-lanes'
import { folderWorkspaceKey } from '../../shared/workspace/identity/workspace-scope'
import { setStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import { agentSessionRecordFixture } from '../native-chat/testing/agent-session-record-test-fixture'
import {
  emptyBotLanes,
  replaceBotLane
} from '../persistence/loading-store/bot-state/bot-lane-state'
import { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { BotItemsStore } from './bot-items-store'
import { botLaneView, createBotLane, editBotLane } from './bot-lanes'

const CHAT_AGY = '00000000-0000-4000-8000-000000000101'
const CHAT_CODEX_1 = '00000000-0000-4000-8000-000000000102'
const CHAT_CODEX_2 = '00000000-0000-4000-8000-000000000103'

describe('bot lane engine drift detection and promotion alignment', () => {
  it('exposes activeAgent, activeModel, and matchesDefaults on BotLaneView and handles fromChat engine mismatch', async () => {
    const bot = makeTestBot({
      id: 'bot-drift',
      agent: 'antigravity',
      folderWorkspaceId: 'ws-drift',
      chatSessionId: CHAT_AGY
    })
    const items = BotItemsStore.open(':memory:')
    const db = new OrchestrationDb(':memory:')
    let laneState = emptyBotLanes()

    const agyView = agentSessionConversationView(
      agentSessionRecordFixture({
        sessionId: CHAT_AGY,
        provider: 'antigravity',
        options: { model: 'gemini-3-flash' },
        location: { workspaceId: folderWorkspaceKey(bot.folderWorkspaceId) }
      })
    )
    const codexView1 = agentSessionConversationView(
      agentSessionRecordFixture({
        sessionId: CHAT_CODEX_1,
        provider: 'codex',
        options: { model: 'gpt-5.4' },
        location: { workspaceId: folderWorkspaceKey(bot.folderWorkspaceId) }
      })
    )
    const codexView2 = agentSessionConversationView(
      agentSessionRecordFixture({
        sessionId: CHAT_CODEX_2,
        provider: 'codex',
        options: { model: 'gpt-5.4' },
        location: { workspaceId: folderWorkspaceKey(bot.folderWorkspaceId) }
      })
    )
    const conversations = new Map([
      [CHAT_AGY, agyView],
      [CHAT_CODEX_1, codexView1],
      [CHAT_CODEX_2, codexView2]
    ])
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: read-only conversation store seam for botLaneView/createBotLane.
    const host = {
      deps: {
        store: {
          getConversation: (id: string) => conversations.get(id) ?? null,
          listConversations: () => [...conversations.values()],
          getVisibleSessionTabIndex: () => ({
            present: true,
            sessionIds: [CHAT_AGY, CHAT_CODEX_1, CHAT_CODEX_2]
          }),
          isSessionTabRetired: () => false,
          isSessionTabVisible: () => true
        }
      }
    } as unknown as StructuredAgentSessionHost
    setStructuredAgentSessionHost(host)

    try {
      const promoteChatItems = vi.fn(async () => 1)
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: targeted runtime seam for createBotLane/editBotLane/botLaneView.
      const runtime = {
        requireStore: () => ({
          getBotLanes: () => laneState,
          saveBotLane: async (lane: Parameters<typeof replaceBotLane>[1]) => {
            laneState = replaceBotLane(laneState, lane)
          }
        }),
        getOrchestrationDb: () => db,
        bots: { list: () => [bot] },
        lookAround: { botOfLook: () => null, botOfTidyUp: () => null },
        listAutomationRuns: () => [],
        botItems: {
          chatRootOf: (id: string) => id,
          store: () => ({ promoteChatItems })
        },
        notifyBotsChanged: () => {}
      } as unknown as OrcaRuntimeService

      // 1. Promoting a temporary codex chat into an antigravity lane retires the codex chat into memberships
      // and clears currentChatId so future turns launch on antigravity instead of silently billing codex.
      const aligned = await createBotLane(runtime, bot, 'owner', {
        slug: 'aligned',
        name: 'Aligned Lane',
        purpose: 'Runs on bot default engine',
        fromChat: CHAT_CODEX_1,
        migrateOpenItems: true
      })
      expect(promoteChatItems).toHaveBeenCalledWith(bot.id, CHAT_CODEX_1, aligned.id, null)
      expect(aligned.currentChatId).toBeNull()
      expect(laneState.memberships.filter((m) => m.laneId === aligned.id)).toMatchObject([
        { chatId: CHAT_CODEX_1, generation: 1, status: 'retired' }
      ])
      expect(botLaneView(runtime, bot, aligned)).toMatchObject({
        currentSessionId: null,
        activeAgent: null,
        activeModel: null,
        matchesDefaults: true
      })

      // 2. Keeping a drifting chat (or editing defaults later without resetting) surfaces matchesDefaults: false.
      const drifting = await createBotLane(runtime, bot, 'owner', {
        slug: 'drifting',
        name: 'Drifting Lane',
        purpose: 'Shows live engine drift transparently',
        fromChat: CHAT_CODEX_2,
        keepChatAgent: true
      })
      expect(drifting.currentChatId).toBe(CHAT_CODEX_2)
      expect(botLaneView(runtime, bot, drifting)).toMatchObject({
        currentSessionId: CHAT_CODEX_2,
        activeAgent: 'codex',
        activeModel: 'gpt-5.4',
        matchesDefaults: false
      })

      // 3. Updating defaults to match codex clears drift; clearing defaults back to "" restores bot inheritance.
      const matched = await editBotLane(runtime, bot, 'owner', 'drifting', {
        defaults: { agent: 'codex', model: 'gpt-5.4' }
      })
      expect(botLaneView(runtime, bot, matched).matchesDefaults).toBe(true)

      const cleared = await editBotLane(runtime, bot, 'owner', 'drifting', {
        defaults: { agent: '', model: '' }
      })
      expect(cleared.defaults).toBeUndefined()
      expect(botLaneView(runtime, bot, cleared)).toMatchObject({
        activeAgent: 'codex',
        matchesDefaults: false
      })
      expect(
        botLaneMatchesDefaults(
          bot,
          { model: 'gemini-3-pro' },
          { agent: 'antigravity', model: 'gemini-3-flash' }
        )
      ).toBe(false)
    } finally {
      setStructuredAgentSessionHost(null)
      db.close()
      items.dispose()
    }
  })
})
