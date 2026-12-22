// @vitest-environment happy-dom

import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useAppStore } from '@/store'
import { AcceptedAgentStatuses } from '@/store/slices/agent-status/status-ownership/accepted-agent-statuses'
import type { Bot } from '../../../../../shared/bot-types'
import { makeTestBotItem } from '../../../../../shared/bots/bot-item.test-fixture'
import { chatPaneKey } from '../../../../../shared/agent-session/view/structured-agent-session-projection'

const { storeItems } = vi.hoisted(() => ({
  storeItems: { current: [] as ReturnType<typeof makeTestBotItem>[] }
}))

vi.mock('./use-bot-items', () => ({
  useBotItems: () => ({ read: { items: storeItems.current } })
}))

const { useSessionBotItems } = await import('./ItemStatusPill')

const BOT = { id: 'bot-a', hostId: 'local' } as Bot

beforeEach(() => {
  storeItems.current = []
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

it('links a lane session to the item of its runtime-only visible dispatch', () => {
  const laneItem = makeTestBotItem(1, {
    lane: { id: 'lane-tools', slug: 'tools', name: 'Tools', state: 'active' }
  })
  const dispatchItem = makeTestBotItem(2, {
    links: [
      {
        kind: 'dispatch',
        ref: 'dispatch-runtime',
        latest: null,
        title: 'Worker',
        state: 'working',
        host: null,
        startedAt: 1,
        settledAt: null,
        report: null,
        pr: null
      }
    ]
  })
  storeItems.current = [laneItem, dispatchItem]
  useAppStore.setState({
    runtimeAgentOrchestrationByPaneKey: {
      [chatPaneKey('worker')]: { taskId: 'task-runtime', dispatchId: 'dispatch-runtime' }
    }
  })

  const { result } = renderHook(() =>
    useSessionBotItems(BOT, 'worker', { id: 'lane-tools', status: 'current' })
  )

  expect(result.current.map((item) => item.number)).toEqual([1, 2])
})

it('re-links when the visible runtime dispatch changes', () => {
  const laneItem = makeTestBotItem(1, {
    lane: { id: 'lane-tools', slug: 'tools', name: 'Tools', state: 'active' }
  })
  const dispatchItem = makeTestBotItem(2, {
    links: [
      {
        kind: 'dispatch',
        ref: 'dispatch-after',
        latest: null,
        title: 'Worker',
        state: 'working',
        host: null,
        startedAt: 1,
        settledAt: null,
        report: null,
        pr: null
      }
    ]
  })
  storeItems.current = [laneItem, dispatchItem]
  useAppStore.setState({
    runtimeAgentOrchestrationByPaneKey: {
      [chatPaneKey('worker')]: { taskId: 'task-runtime', dispatchId: 'dispatch-before' }
    }
  })
  const { result } = renderHook(() =>
    useSessionBotItems(BOT, 'worker', { id: 'lane-tools', status: 'current' })
  )
  expect(result.current.map((item) => item.number)).toEqual([1])

  act(() => {
    useAppStore.setState({
      runtimeAgentOrchestrationByPaneKey: {
        [chatPaneKey('worker')]: { taskId: 'task-runtime', dispatchId: 'dispatch-after' }
      }
    })
  })

  expect(result.current.map((item) => item.number)).toEqual([1, 2])
})
