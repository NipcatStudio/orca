// @vitest-environment happy-dom

import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useAppStore } from '@/store'
import { AcceptedAgentStatuses } from '@/store/slices/agent-status/status-ownership/accepted-agent-statuses'
import { chatPaneKey } from '../../../../../shared/agent-session/view/structured-agent-session-projection'

const { resolveBotWorkerSessionLink } = vi.hoisted(() => ({
  resolveBotWorkerSessionLink: vi.fn(() => ({ dispatchId: null, items: [], lane: null }))
}))

vi.mock('../../../../../shared/bots/bot-worker-session-link', () => ({
  resolveBotWorkerSessionLink
}))
vi.mock('@/lib/bot-catalog', () => ({
  useBots: () => [{ id: 'bot-a', hostId: 'local', folderWorkspaceId: 'folder', name: 'Bot' }],
  useBotsEnabled: () => true
}))
vi.mock('../../bots/use-bot-chat-tree', () => ({ useBotOwnChatTree: () => ({ chats: [] }) }))
vi.mock('../../bots/use-bot-lanes', () => ({ useBotLanes: () => ({ lanes: [] }) }))
vi.mock('../../bots/items/use-bot-items', () => ({ useBotItems: () => ({ read: { items: [] } }) }))
vi.mock('../../bots/items/ItemStatusPill', () => ({ ItemStatusPill: () => null }))

const { NativeChatWorkerBotLink } = await import('./NativeChatWorkerBotLink')

const WORKER = chatPaneKey('worker')

beforeEach(() => {
  resolveBotWorkerSessionLink.mockClear()
  useAppStore.setState({
    runtimeAgentOrchestrationByPaneKey: {},
    remoteAgentOrchestrationByHost: {},
    agentStatusByPaneKey: new AcceptedAgentStatuses(),
    unifiedTabsByWorktree: {},
    tabsByWorktree: {},
    ptyIdsByTabId: {},
    removedRuntimeEnvironmentIds: new Set()
  })
})

afterEach(cleanup)

it('passes the visible runtime dispatch to the worker link resolver', () => {
  useAppStore.setState({
    runtimeAgentOrchestrationByPaneKey: {
      [WORKER]: { taskId: 'task-runtime', dispatchId: 'dispatch-runtime' }
    }
  })

  render(<NativeChatWorkerBotLink sessionId="worker" />)

  expect(resolveBotWorkerSessionLink).toHaveBeenCalledWith(
    expect.objectContaining({ contextDispatchId: 'dispatch-runtime' })
  )
})
