// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { Bot } from '../../../../shared/bot-types'
import type { BotChatTreeChat, BotChatTreeWorker } from '../../../../shared/bots/bot-chat-tree'
import { makeTestBotItem } from '../../../../shared/bots/bot-item.test-fixture'
import type { BotItemLinkView } from '../../../../shared/bots/bot-items'
import type { BotLaneView } from '../../../../shared/bots/bot-lanes'

const { openBotLane, resetBotLaneRpc, archiveBotLaneRpc } = vi.hoisted(() => ({
  openBotLane: vi.fn(),
  resetBotLaneRpc: vi.fn().mockResolvedValue({}),
  archiveBotLaneRpc: vi.fn().mockResolvedValue({})
}))

vi.mock('./bot-session-open', () => ({
  openBotLane,
  openBotSession: vi.fn(),
  openWorkspaceChatRow: vi.fn()
}))
vi.mock('./use-bot-lanes', async (actual) => ({
  ...(await actual<Record<string, unknown>>()),
  resetBotLaneRpc,
  archiveBotLaneRpc
}))
vi.mock('./BotChatTreeWorkerRow', () => ({
  BotChatTreeWorkerRow: ({
    worker,
    item
  }: {
    worker: BotChatTreeWorker
    item?: { number: number } | null
  }) => (
    <div data-testid={`worker-${worker.dispatchId ?? worker.key}`}>
      {worker.title}
      {item ? ` #${item.number}` : ''}
    </div>
  )
}))

const { PinnedLanesSection } = await import('./PinnedLanesSection')

const BOT: Bot = {
  id: 'bot-1',
  name: 'Whale',
  hostId: 'local',
  folder: 'whale',
  folderWorkspaceId: 'fw-1',
  agent: 'codex',
  avatar: null,
  paused: false,
  permissionMode: 'ask',
  notifications: { needsPermission: true, taskComplete: true, couldNotFinish: true },
  members: [],
  slack: null,
  chatSessionId: 'chat-home',
  linear: null,
  github: null,
  createdAt: 1,
  updatedAt: 1
}

function lane(overrides: Partial<BotLaneView>): BotLaneView {
  return {
    id: 'lane-1',
    botId: 'bot-1',
    homeOf: 'owner',
    slug: 'tools',
    name: 'Tools',
    purpose: 'Tools maintenance',
    charterRevision: 1,
    currentChatId: 'chat-tools',
    currentSessionId: 'chat-tools',
    state: 'active',
    sortOrder: 10,
    version: 1,
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  }
}

function chat(
  chatId: string,
  running: BotChatTreeWorker[] = [],
  finished: BotChatTreeWorker[] = []
): BotChatTreeChat {
  return {
    chatId,
    title: chatId,
    origin: 'side',
    live: 'idle',
    lastActiveAt: 100,
    unread: false,
    closed: false,
    running,
    runningTotal: running.length,
    finished,
    finishedTotal: finished.length,
    failedTotal: finished.filter((w) => w.state === 'failed').length
  }
}

function worker(id: string, state: BotChatTreeWorker['state'] = 'running'): BotChatTreeWorker {
  return {
    key: id,
    dispatchId: id,
    title: `Worker ${id}`,
    state,
    startedAt: 10,
    worktreeId: 'same-workspace'
  }
}

function dispatchLink(ref: string): BotItemLinkView {
  return {
    kind: 'dispatch',
    ref,
    latest: null,
    title: null,
    state: 'working',
    host: null,
    startedAt: null,
    settledAt: null,
    report: null,
    pr: null
  }
}

afterEach(() => {
  cleanup()
  openBotLane.mockClear()
  resetBotLaneRpc.mockClear()
  archiveBotLaneRpc.mockClear()
})

it('renders pinned lanes with status badges, collapsed alerts, and non-merging worker folding', () => {
  const homeLane = lane({
    id: 'lane-home',
    slug: 'home',
    name: 'Home',
    purpose: 'Main user interaction',
    currentChatId: 'chat-home',
    currentSessionId: 'chat-home',
    sortOrder: 0
  })
  const ueLane = lane({
    id: 'lane-ue',
    slug: 'ue',
    name: 'DemoApp UE',
    purpose: 'UE build and timeline',
    currentChatId: 'chat-ue',
    currentSessionId: 'chat-ue',
    sortOrder: 1
  })
  const toolsLane = lane({
    id: 'lane-tools',
    slug: 'tools',
    name: 'Orca Tools',
    purpose: 'Bot lanes UI',
    currentChatId: 'chat-tools',
    currentSessionId: 'chat-tools',
    sortOrder: 2
  })

  const homeChat = chat('chat-home', [worker('w-home', 'running')])
  const ueChat = chat('chat-ue', [worker('w-ue-ask', 'needs-you')], [worker('w-ue-fail', 'failed')])
  const toolsChat = chat('chat-tools', [worker('w-tools', 'running')])

  const items = [
    makeTestBotItem(15, {
      status: 'needs_you',
      lane: { id: 'lane-ue', slug: 'ue', name: 'DemoApp UE', state: 'active' },
      links: [dispatchLink('w-ue-ask')]
    }),
    makeTestBotItem(28, {
      status: 'working',
      lane: { id: 'lane-tools', slug: 'tools', name: 'Orca Tools', state: 'active' },
      links: [dispatchLink('w-tools')]
    })
  ]

  const { container } = render(
    <PinnedLanesSection
      bot={BOT}
      lanes={[homeLane, ueLane, toolsLane]}
      chats={[homeChat, ueChat, toolsChat]}
      items={items}
      offline={false}
      onNewLane={vi.fn()}
      onEditLane={vi.fn()}
    />
  )

  const ueRow = container.querySelector('[data-pinned-lane="ue"]')!
  const toolsRow = container.querySelector('[data-pinned-lane="tools"]')!
  // Collapsed UE lane still surfaces needs-you and failed alerts plus badges.
  expect(ueRow.querySelector('[data-lane-alert="needs-you"]')).not.toBeNull()
  expect(ueRow.querySelector('[data-lane-alert="failed"]')).not.toBeNull()
  expect(ueRow.querySelector('[data-lane-item-badge="needs_you"]')?.textContent).toContain(
    '1 needs you'
  )
  expect(toolsRow.querySelector('[data-lane-item-badge="working"]')?.textContent).toContain(
    '1 open'
  )
  expect(toolsRow.querySelector('[data-lane-worker-badge]')?.textContent).toContain('1 worker')

  // Clicking row opens the lane.
  fireEvent.click(screen.getByRole('button', { name: 'DemoApp UE' }))
  expect(openBotLane).toHaveBeenCalledWith(BOT, 'lane-ue', { workspaceId: undefined })

  // Unfolding Orca Tools reveals only Orca Tools's worker despite shared worktreeId.
  fireEvent.click(screen.getByRole('button', { name: 'Unfold Orca Tools' }))
  expect(screen.getByTestId('worker-w-tools').textContent).toContain('#28')
  expect(screen.queryByTestId('worker-w-ue-ask')).toBeNull()
  expect(screen.queryByTestId('worker-w-home')).toBeNull()
})
