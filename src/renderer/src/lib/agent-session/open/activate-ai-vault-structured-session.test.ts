import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { toast } from 'sonner'
import { useAppStore } from '@/store/index'
import {
  setLocalRuntimeCapabilitiesForTests,
  setLocalRuntimeIdForTests
} from '@/runtime/hosts/capabilities/local-runtime-capabilities'
import type { PublicKnownRuntimeEnvironment } from '../../../../../shared/remote-runtime/host-catalog/runtime-environments'
import type { RuntimeClientTarget } from '../../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import type * as WorktreeActivation from '@/lib/workspace/activation/worktree-activation'
import { openDesktopStructuredSession } from './activate-ai-vault-structured-session'
import { structuredSessionOpenFeedbackText } from './structured-session-open-feedback-text'

const rpc = vi.hoisted(() =>
  vi.fn<(host: RuntimeClientTarget, method: string) => Promise<unknown>>()
)

vi.mock('sonner', () => ({ toast: { error: vi.fn(), info: vi.fn() } }))
vi.mock('@/runtime/rpc/calls/runtime-rpc-call', () => ({
  callRuntimeRpc: (host: RuntimeClientTarget, method: string) => rpc(host, method),
  callRuntimeRpcResponse: async (host: RuntimeClientTarget, method: string) => ({
    ok: true,
    result: await rpc(host, method)
  })
}))
vi.mock('@/lib/workspace/activation/worktree-activation', async (load) => ({
  ...(await load<typeof WorktreeActivation>()),
  activateAndRevealWorktree: (worktreeId: string) => {
    useAppStore.setState({ activeWorktreeId: worktreeId, activeView: 'terminal' })
  }
}))

const ENV_B = 'env_b'
const ENV_C = 'env_c'
const WORKER_WT = 'repo::/worker'
const WORKER_CHAT = 'chat-worker-1'

const senderSource = {
  kind: 'sender' as const,
  party: { address: 'dispatch:ctx_worker_1', terminalHandle: null, orcaSessionId: null },
  messageIds: [],
  displayName: 'Remote Worker'
}

const seedEnvironments = (
  ...environments: { id: string; name: string; runtimeId: string | null }[]
) =>
  useAppStore.setState({
    runtimeEnvironmentCatalogHydrated: true,
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: tests only read id, name, runtimeId.
    runtimeEnvironments: environments as unknown as PublicKnownRuntimeEnvironment[]
  })

const seedChatTab = (
  worktreeId: string,
  sessionId: string,
  executionHostId?: `runtime:${string}`
) =>
  useAppStore.getState().createUnifiedTab(worktreeId, 'agent-session', {
    entityId: sessionId,
    label: 'Worker Chat',
    agentSessionAgent: 'codex',
    ...(executionHostId ? { executionHostId } : {}),
    activate: false
  })

const hostKey = (host: RuntimeClientTarget) =>
  host.kind === 'local' ? 'local' : host.environmentId

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState(), true)
  setLocalRuntimeCapabilitiesForTests(null)
  setLocalRuntimeIdForTests(null)
  rpc.mockReset()
  vi.mocked(toast.error).mockReset()
})

afterEach(() => {
  setLocalRuntimeCapabilitiesForTests(null)
  setLocalRuntimeIdForTests(null)
})

it('opens a 2-host boomerang worker locally when pairedServerRuntimeId matches local runtimeId', async () => {
  setLocalRuntimeIdForTests('rt_local')
  seedEnvironments({ id: ENV_B, name: 'Host B', runtimeId: 'rt_b' })
  seedChatTab(WORKER_WT, WORKER_CHAT)
  rpc.mockImplementation(async (host, method) => {
    if (host.kind === 'environment' && host.environmentId === ENV_B) {
      return {
        location: null,
        pairedServer: 'env_a_on_b',
        pairedServerRuntimeId: 'rt_local'
      }
    }
    if (host.kind === 'local' && method === 'orchestration.partyOpen') {
      return { location: { kind: 'chat', sessionId: WORKER_CHAT, worktreeId: WORKER_WT } }
    }
    return { location: null }
  })

  const result = await openDesktopStructuredSession(senderSource, {
    target: { kind: 'environment', environmentId: ENV_B }
  })

  expect(result).toMatchObject({ kind: 'opened', target: { sessionId: WORKER_CHAT } })
  expect(rpc.mock.calls.map(([host, method]) => [hostKey(host), method])).toEqual([
    [ENV_B, 'orchestration.partyOpen'],
    ['local', 'orchestration.partyOpen'],
    ['local', 'session.tabs.activate']
  ])
  expect(toast.error).not.toHaveBeenCalled()
})

it('probes local once for legacy servers without pairedServerRuntimeId and opens if present locally', async () => {
  seedEnvironments({ id: ENV_B, name: 'Host B', runtimeId: 'rt_b' })
  seedChatTab(WORKER_WT, WORKER_CHAT)
  rpc.mockImplementation(async (host) => {
    if (host.kind === 'environment' && host.environmentId === ENV_B) {
      return { location: null, pairedServer: 'env_a_on_b' }
    }
    return { location: { kind: 'chat', sessionId: WORKER_CHAT, worktreeId: WORKER_WT } }
  })

  const result = await openDesktopStructuredSession(senderSource, {
    target: { kind: 'environment', environmentId: ENV_B }
  })

  expect(result).toMatchObject({ kind: 'opened', target: { sessionId: WORKER_CHAT } })
  expect(rpc.mock.calls.map(([host, method]) => [hostKey(host), method])).toEqual([
    [ENV_B, 'orchestration.partyOpen'],
    ['local', 'orchestration.partyOpen'],
    ['local', 'session.tabs.activate']
  ])
  expect(toast.error).not.toHaveBeenCalled()
})

it('reports notLocated without a second hop when legacy fallback local probe misses or tries to re-hop', async () => {
  seedEnvironments({ id: ENV_B, name: 'Host B', runtimeId: 'rt_b' })
  rpc.mockImplementation(async (host) => {
    if (host.kind === 'environment' && host.environmentId === ENV_B) {
      return { location: null, pairedServer: 'env_c_on_b' }
    }
    // Even if local returns another pairedServer, strict single-hop must not chain a 2nd hop.
    return { location: null, pairedServer: ENV_C }
  })

  const result = await openDesktopStructuredSession(senderSource, {
    target: { kind: 'environment', environmentId: ENV_B }
  })

  expect(result).toMatchObject({ kind: 'failed', failure: { reason: 'unknown' } })
  expect(rpc.mock.calls.map(([host, method]) => [hostKey(host), method])).toEqual([
    [ENV_B, 'orchestration.partyOpen'],
    ['local', 'orchestration.partyOpen']
  ])
  expect(toast.error).toHaveBeenCalledWith(
    structuredSessionOpenFeedbackText.notLocated('Remote Worker')
  )
})

it('maps 3-host pairedServerRuntimeId to another paired server and opens the worker there', async () => {
  setLocalRuntimeIdForTests('rt_local')
  seedEnvironments(
    { id: ENV_B, name: 'Host B', runtimeId: 'rt_b' },
    { id: ENV_C, name: 'Host C', runtimeId: 'rt_c' }
  )
  seedChatTab(WORKER_WT, WORKER_CHAT, `runtime:${ENV_C}`)
  rpc.mockImplementation(async (host) => {
    if (host.kind === 'environment' && host.environmentId === ENV_B) {
      return {
        location: null,
        pairedServer: 'env_c_on_b',
        pairedServerRuntimeId: 'rt_c'
      }
    }
    if (host.kind === 'environment' && host.environmentId === ENV_C) {
      return { location: { kind: 'chat', sessionId: WORKER_CHAT, worktreeId: WORKER_WT } }
    }
    return { location: null }
  })

  const result = await openDesktopStructuredSession(senderSource, {
    target: { kind: 'environment', environmentId: ENV_B }
  })

  expect(result).toMatchObject({ kind: 'opened', target: { sessionId: WORKER_CHAT } })
  expect(rpc.mock.calls.map(([host, method]) => [hostKey(host), method])).toEqual([
    [ENV_B, 'orchestration.partyOpen'],
    [ENV_C, 'orchestration.partyOpen'],
    [ENV_C, 'session.tabs.activate']
  ])
  expect(toast.error).not.toHaveBeenCalled()
})

it('never loops back when pairedServerRuntimeId points to the original owner', async () => {
  setLocalRuntimeIdForTests('rt_local')
  seedEnvironments({ id: ENV_B, name: 'Host B', runtimeId: 'rt_b' })
  rpc.mockResolvedValue({
    location: null,
    pairedServer: 'env_self_on_b',
    pairedServerRuntimeId: 'rt_b'
  })

  const result = await openDesktopStructuredSession(senderSource, {
    target: { kind: 'environment', environmentId: ENV_B }
  })

  expect(result).toMatchObject({ kind: 'failed', failure: { reason: 'unknown' } })
  expect(rpc).toHaveBeenCalledTimes(1)
  expect(toast.error).toHaveBeenCalledWith(
    structuredSessionOpenFeedbackText.notLocated('Remote Worker')
  )
})

it('reports notLocated without hopping when pairedServerRuntimeId is unknown', async () => {
  setLocalRuntimeIdForTests('rt_local')
  seedEnvironments({ id: ENV_B, name: 'Host B', runtimeId: 'rt_b' })
  rpc.mockResolvedValue({
    location: null,
    pairedServer: 'env_unknown_on_b',
    pairedServerRuntimeId: 'rt_unknown'
  })

  const result = await openDesktopStructuredSession(senderSource, {
    target: { kind: 'environment', environmentId: ENV_B }
  })

  expect(result).toMatchObject({ kind: 'failed', failure: { reason: 'unknown' } })
  expect(rpc).toHaveBeenCalledTimes(1)
  expect(toast.error).toHaveBeenCalledWith(
    structuredSessionOpenFeedbackText.notLocated('Remote Worker')
  )
})

it('resolves local runtimeId lazily on cold start before deciding 2-host boomerang vs notLocated', async () => {
  seedEnvironments({ id: ENV_B, name: 'Host B', runtimeId: 'rt_b' })
  seedChatTab(WORKER_WT, WORKER_CHAT)
  const previousWindow = globalThis.window
  const getStatus = vi.fn(async () => ({ runtimeId: 'rt_cold_local', capabilities: [] }))
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: narrow preload mock for runtime.getStatus.
  globalThis.window = {
    ...previousWindow,
    api: { ...previousWindow?.api, runtime: { getStatus } }
  } as unknown as Window & typeof globalThis
  try {
    rpc.mockImplementation(async (host) => {
      if (host.kind === 'environment' && host.environmentId === ENV_B) {
        return {
          location: null,
          pairedServer: 'env_a_on_b',
          pairedServerRuntimeId: 'rt_cold_local'
        }
      }
      return { location: { kind: 'chat', sessionId: WORKER_CHAT, worktreeId: WORKER_WT } }
    })

    const result = await openDesktopStructuredSession(senderSource, {
      target: { kind: 'environment', environmentId: ENV_B }
    })

    expect(getStatus).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ kind: 'opened', target: { sessionId: WORKER_CHAT } })
    expect(rpc.mock.calls.map(([host, method]) => [hostKey(host), method])).toEqual([
      [ENV_B, 'orchestration.partyOpen'],
      ['local', 'orchestration.partyOpen'],
      ['local', 'session.tabs.activate']
    ])
  } finally {
    globalThis.window = previousWindow
  }
})

it('preserves local -> paired server open regression', async () => {
  setLocalRuntimeIdForTests('rt_local')
  seedEnvironments({ id: ENV_B, name: 'Host B', runtimeId: 'rt_b' })
  seedChatTab(WORKER_WT, WORKER_CHAT, `runtime:${ENV_B}`)
  rpc.mockImplementation(async (host) => {
    if (host.kind === 'local') {
      return {
        location: null,
        pairedServer: ENV_B,
        pairedServerRuntimeId: 'rt_b'
      }
    }
    return { location: { kind: 'chat', sessionId: WORKER_CHAT, worktreeId: WORKER_WT } }
  })

  const result = await openDesktopStructuredSession(senderSource, { target: { kind: 'local' } })

  expect(result).toMatchObject({ kind: 'opened', target: { sessionId: WORKER_CHAT } })
  expect(rpc.mock.calls.map(([host, method]) => [hostKey(host), method])).toEqual([
    ['local', 'orchestration.partyOpen'],
    [ENV_B, 'orchestration.partyOpen'],
    [ENV_B, 'session.tabs.activate']
  ])
  expect(toast.error).not.toHaveBeenCalled()
})
