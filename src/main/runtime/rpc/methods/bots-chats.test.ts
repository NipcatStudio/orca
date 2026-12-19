import { expect, it } from 'vitest'
import type { AgentSessionConversationView } from '../../../../shared/agent-session/lifecycle/leases/agent-session-conversation-view'
import { botChatRecordRow } from './bots-chats'

function chatRecord(reply: string): AgentSessionConversationView {
  return {
    sessionId: 'orca-chat-1',
    provider: 'claude',
    location: {
      executionHostId: 'local',
      wslDistro: null,
      workspaceId: 'folder:bot-home',
      workspaceKind: 'folder'
    },
    createdAt: 1,
    updatedAt: 2,
    providerHandleChain: [],
    lastTurn: {
      state: 'settled',
      outcome: 'success',
      at: 10,
      prompt: 'Background update',
      reply
    }
  } as unknown as AgentSessionConversationView
}

it('scrubs dirty-tail NO_REPLY from lastSaid while keeping real replies intact', () => {
  const dirtySamples = [
    'NO_REPLY',
    'NO_REPLY力量\n',
    "NO_REPLYを進めた\nWait — caught myself before emitting! Let's output EXACTLY `NO_REPLY` with zero extra characters.NO_REPLY",
    'NO_REPLYを進めた\nSTOP! Output literally ONLY `NO_REPLY`.NO_REPLY\n',
    'NO_REPLYrestore\nOutput strictly `NO_REPLY` only!NO_REPLY\n'
  ]
  for (const sample of dirtySamples) {
    const row = botChatRecordRow(chatRecord(sample), (id) => id, new Map())
    expect(row?.lastSaid, JSON.stringify(sample)).toBeNull()
  }
  const kept = botChatRecordRow(chatRecord('NO_REPLY: 已完成任务'), (id) => id, new Map())
  expect(kept?.lastSaid).toBe('NO_REPLY: 已完成任务')
})
