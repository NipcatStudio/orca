import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  activate: vi.fn(),
  dispatch: vi.fn(),
  state: {
    activeWorktreeId: 'worktree-1',
    isNavigatingHistory: false,
    recordWorktreeVisit: vi.fn()
  }
}))

vi.mock('@/store', () => ({ useAppStore: { getState: () => mocks.state } }))
vi.mock('@/lib/agent-session/open/session-open-deps', () => ({ sessionOpenDeps: vi.fn() }))
vi.mock('./agent-session/open/activate-ai-vault-structured-session', () => ({
  activateAiVaultStructuredSession: mocks.activate,
  structuredSessionOpenFeedback: {}
}))
vi.mock('./agent-session/open/open-agent-message-sender', () => ({
  openOrchestrationDispatch: mocks.dispatch
}))
vi.mock('./agent-session/open/open-located-agent-message-sender', () => ({
  showLookupFailure: vi.fn()
}))
vi.mock('@/runtime/rpc/calls/runtime-rpc-call', () => ({ callRuntimeRpc: vi.fn() }))
vi.mock('@/components/terminal-pane/agent-status/stale-agent-row', () => ({
  showAgentPaneUnavailable: vi.fn()
}))
vi.mock('@/components/right-sidebar/ai-vault/session-actions/ai-vault-session-log-open', () => ({
  openAiVaultSessionLogInOrca: vi.fn()
}))
vi.mock(
  '@/components/right-sidebar/ai-vault/session-actions/ai-vault-session-path-actions',
  () => ({
    canOpenAiVaultSessionLogInOrca: vi.fn()
  })
)
vi.mock('./workspace/activation/reveal-terminal-pane', () => ({ revealTerminalPane: vi.fn() }))
vi.mock('./workspace/activation/worktree-activation', () => ({
  activateAndRevealWorkspaceWithOutcome: vi.fn()
}))
vi.mock('./workspace/ownership/window-ownership-client', () => ({
  isWorkspaceOwnedByThisWindow: vi.fn(),
  workspaceRefForRenderer: vi.fn()
}))
vi.mock('./workspace/ownership/worktree-runtime-owner', () => ({
  getKnownExecutionHostIdForWorktree: vi.fn()
}))

import { openOrchestrationWorker } from './open-orchestration-worker'

describe.each(['chat', 'dispatch'] as const)('worker visit after %s opening', (path) => {
  const worker = {
    dispatchId: 'dispatch-1',
    title: 'Worker',
    worktreeId: 'worktree-1',
    chatSessionId: path === 'chat' ? 'chat-1' : null
  }

  beforeEach(() => {
    vi.resetAllMocks()
    mocks.state.activeWorktreeId = 'worktree-1'
    mocks.state.isNavigatingHistory = false
  })

  function beginOpen(signal?: AbortSignal) {
    const opening = Promise.withResolvers<boolean>()
    mocks.activate.mockReturnValue(opening.promise)
    mocks.dispatch.mockReturnValue(opening.promise)
    const result = openOrchestrationWorker(worker, { kind: 'local' }, signal)
    expect(mocks.state.recordWorktreeVisit).not.toHaveBeenCalled()
    return { result, resolve: opening.resolve }
  }

  it('records a successful completed open for an already active workspace', async () => {
    const pending = beginOpen()
    pending.resolve(true)
    await expect(pending.result).resolves.toBe(true)
    expect(mocks.state.recordWorktreeVisit).toHaveBeenCalledExactlyOnceWith('worktree-1')
  })

  it('does not record a failed open', async () => {
    const pending = beginOpen()
    pending.resolve(false)
    await expect(pending.result).resolves.toBe(false)
    expect(mocks.state.recordWorktreeVisit).not.toHaveBeenCalled()
  })

  it('does not record an open cancelled while awaiting the destination', async () => {
    const controller = new AbortController()
    const pending = beginOpen(controller.signal)
    controller.abort()
    pending.resolve(true)
    await pending.result
    expect(mocks.state.recordWorktreeVisit).not.toHaveBeenCalled()
  })

  it('does not record when history navigation starts during the open', async () => {
    const pending = beginOpen()
    mocks.state.isNavigatingHistory = true
    pending.resolve(true)
    await pending.result
    expect(mocks.state.recordWorktreeVisit).not.toHaveBeenCalled()
  })

  it('retains the initial workspace condition across an asynchronous workspace switch', async () => {
    mocks.state.activeWorktreeId = 'other-worktree'
    const pending = beginOpen()
    mocks.state.activeWorktreeId = 'worktree-1'
    pending.resolve(true)
    await pending.result
    expect(mocks.state.recordWorktreeVisit).not.toHaveBeenCalled()
  })

  it('does not record an open that began during history navigation', async () => {
    mocks.state.isNavigatingHistory = true
    const pending = beginOpen()
    mocks.state.isNavigatingHistory = false
    pending.resolve(true)
    await pending.result
    expect(mocks.state.recordWorktreeVisit).not.toHaveBeenCalled()
  })
})
