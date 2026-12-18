// @vitest-environment happy-dom

import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { useAppStore } from '@/store'
import { AcceptedAgentStatuses } from '@/store/slices/agent-status/status-ownership/accepted-agent-statuses'
import { makeStructuredChatTab } from '@/store/slices/tabs/tab-group.test-fixture'
import type { AgentStatusEntry } from '../../../../shared/agent-status/contracts/agent-status-types'
import {
  chatPaneKey,
  structuredAgentSessionTabId
} from '../../../../shared/agent-session/view/structured-agent-session-projection'
import { toRuntimeExecutionHostId } from '../../../../shared/execution-host/execution-host'
import { useVisibleAgentOrchestrationForPane } from './use-visible-agent-orchestration'

const WORKER = chatPaneKey('worker')
const HOST = toRuntimeExecutionHostId('wsl-ubuntu')

function remoteWorkerChat(sessionId: string) {
  return makeStructuredChatTab({
    id: structuredAgentSessionTabId(sessionId),
    entityId: sessionId,
    worktreeId: 'wt-wsl',
    executionHostId: HOST
  })
}

function embeddedStatus(orchestration: { taskId: string; dispatchId: string }): AgentStatusEntry {
  return {
    paneKey: WORKER,
    state: 'working',
    prompt: '',
    updatedAt: 0,
    stateStartedAt: 0,
    stateHistory: [],
    orchestration
  }
}

beforeEach(() => {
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

it('reads a dispatch that exists only in runtimeAgentOrchestrationByPaneKey', () => {
  useAppStore.setState({
    runtimeAgentOrchestrationByPaneKey: {
      [WORKER]: { taskId: 'task-runtime', dispatchId: 'dispatch-runtime' }
    }
  })

  const { result } = renderHook(() => useVisibleAgentOrchestrationForPane(WORKER))

  expect(result.current?.dispatchId).toBe('dispatch-runtime')
})

it('uses the host context for a pane whose local and remote contexts share a key', () => {
  useAppStore.setState({
    runtimeAgentOrchestrationByPaneKey: {
      [WORKER]: { taskId: 'task-local', dispatchId: 'dispatch-local' }
    },
    remoteAgentOrchestrationByHost: {
      [HOST]: { [WORKER]: { taskId: 'task-remote', dispatchId: 'dispatch-remote' } }
    },
    agentStatusByPaneKey: new AcceptedAgentStatuses(
      new Map([
        [WORKER, embeddedStatus({ taskId: 'task-embedded', dispatchId: 'dispatch-embedded' })]
      ])
    ),
    unifiedTabsByWorktree: { 'wt-wsl': [remoteWorkerChat('worker')] }
  })

  const { result } = renderHook(() => useVisibleAgentOrchestrationForPane(WORKER))

  expect(result.current?.dispatchId).toBe('dispatch-remote')
})

it('updates when only runtimeAgentOrchestrationByPaneKey changes', () => {
  useAppStore.setState({
    runtimeAgentOrchestrationByPaneKey: {
      [WORKER]: { taskId: 'task-runtime', dispatchId: 'dispatch-before' }
    }
  })
  const { result } = renderHook(() => useVisibleAgentOrchestrationForPane(WORKER))

  act(() => {
    useAppStore.setState({
      runtimeAgentOrchestrationByPaneKey: {
        [WORKER]: { taskId: 'task-runtime', dispatchId: 'dispatch-after' }
      }
    })
  })

  expect(result.current?.dispatchId).toBe('dispatch-after')
})

it('updates when only remoteAgentOrchestrationByHost changes', () => {
  useAppStore.setState({
    remoteAgentOrchestrationByHost: {
      [HOST]: { [WORKER]: { taskId: 'task-remote', dispatchId: 'dispatch-before' } }
    },
    unifiedTabsByWorktree: { 'wt-wsl': [remoteWorkerChat('worker')] }
  })
  const { result } = renderHook(() => useVisibleAgentOrchestrationForPane(WORKER))

  act(() => {
    useAppStore.setState({
      remoteAgentOrchestrationByHost: {
        [HOST]: { [WORKER]: { taskId: 'task-remote', dispatchId: 'dispatch-after' } }
      }
    })
  })

  expect(result.current?.dispatchId).toBe('dispatch-after')
})

it('keeps the runtime projection over a conflicting embedded status', () => {
  useAppStore.setState({
    runtimeAgentOrchestrationByPaneKey: {
      [WORKER]: { taskId: 'task-runtime', dispatchId: 'dispatch-runtime' }
    },
    agentStatusByPaneKey: new AcceptedAgentStatuses(
      new Map([
        [WORKER, embeddedStatus({ taskId: 'task-embedded', dispatchId: 'dispatch-embedded' })]
      ])
    )
  })

  const { result } = renderHook(() => useVisibleAgentOrchestrationForPane(WORKER))

  expect(result.current?.dispatchId).toBe('dispatch-runtime')
})
