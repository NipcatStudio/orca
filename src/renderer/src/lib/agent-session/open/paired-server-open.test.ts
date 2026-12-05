import { afterEach, expect, it, vi } from 'vitest'
import { toast } from 'sonner'
import { useAppStore } from '@/store/index'
import { setLocalRuntimeIdForTests } from '@/runtime/hosts/capabilities/local-runtime-capabilities'
import type { PublicKnownRuntimeEnvironment } from '../../../../../shared/remote-runtime/host-catalog/runtime-environments'
import type { RuntimeEnvironmentStatus } from '../../../../../shared/remote-runtime/host-status/runtime-host-status'
import type { StructuredSessionOpenResult } from '../../../../../shared/agent-session/view/open-structured-agent-session'
import { openOnPairedServer, openOnPairedTarget, pairedServerToAsk } from './paired-server-open'
import { structuredSessionOpenFeedback } from './activate-ai-vault-structured-session'

vi.mock('sonner', () => ({ toast: { error: vi.fn(), info: vi.fn() } }))

afterEach(() => {
  useAppStore.setState(useAppStore.getInitialState(), true)
  setLocalRuntimeIdForTests(null)
  vi.mocked(toast.error).mockReset()
})

const paired = (...environments: { id: string; name: string; runtimeId?: string | null }[]) =>
  useAppStore.setState({
    runtimeEnvironmentCatalogHydrated: true,
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the open reads only id, name, and runtimeId.
    runtimeEnvironments: environments.map((env) => ({
      runtimeId: null,
      ...env
    })) as unknown as PublicKnownRuntimeEnvironment[]
  })

const pairedFailure = (
  pairedServer: string,
  pairedServerRuntimeId?: string
): StructuredSessionOpenResult => ({
  kind: 'failed',
  failure: {
    reason: 'unknown',
    beforeEffects: true,
    pairedServer,
    ...(pairedServerRuntimeId ? { pairedServerRuntimeId } : {})
  }
})

// A worker on a server this desktop no longer pairs with is never asked for there: no call, no Retry.
it('names the lost pairing without calling a server this desktop no longer pairs with', async () => {
  paired({ id: 'env_other', name: 'Other' })
  const open = vi.fn()
  const result = await openOnPairedServer('env_gone', 'Worker', structuredSessionOpenFeedback, open)
  expect(open).not.toHaveBeenCalled()
  expect(result).toEqual({ kind: 'failed', failure: { reason: 'unknown', beforeEffects: true } })
  expect(toast.error).toHaveBeenCalledWith(
    "Worker runs on a computer this Orca is no longer paired with, so it can't open it."
  )
})

// A call that throws (an offline server, a pairing removed mid-open) settles with the server's name.
it('settles a call to the server that throws, naming the server', async () => {
  paired({ id: 'env_server', name: 'windows 2' })
  const open = vi
    .fn()
    .mockRejectedValue(new Error("Error invoking remote method 'runtimeEnvironments:call'"))
  const result = await openOnPairedServer(
    'env_server',
    'Worker',
    structuredSessionOpenFeedback,
    open
  )
  expect(open).toHaveBeenCalledWith(
    { kind: 'environment', environmentId: 'env_server' },
    expect.anything()
  )
  expect(result).toEqual({ kind: 'failed', failure: { reason: 'unknown', beforeEffects: true } })
  expect(toast.error).toHaveBeenCalledWith("Orca couldn't reach windows 2 to open Worker.")
})

// The server answered that it has no such worker: say so naming it, not the generic "can't find" text.
it('names the server when it finds no chat or terminal for the worker', async () => {
  paired({ id: 'env_server', name: 'windows 2' })
  await openOnPairedServer(
    'env_server',
    'Worker',
    structuredSessionOpenFeedback,
    async (_host, feedback) => {
      feedback.notLocated?.('Worker')
      return { kind: 'failed', failure: { reason: 'unknown', beforeEffects: true } }
    }
  )
  expect(toast.error).toHaveBeenCalledWith('Worker is no longer running on windows 2.')
})

// The server's environment IDs name its own pairings: one it reports never becomes, or is replaced by, one of ours.
it('refuses a terminal the server places on another computer instead of addressing it to the server', async () => {
  paired({ id: 'env_server', name: 'windows 2' })
  const result = await openOnPairedServer(
    'env_server',
    'Worker',
    structuredSessionOpenFeedback,
    async () => ({
      kind: 'terminal',
      handle: 'term_far',
      environmentId: 'env_third'
    })
  )
  expect(result).toEqual({ kind: 'failed', failure: { reason: 'unknown', beforeEffects: true } })
  const own = await openOnPairedServer(
    'env_server',
    'Worker',
    structuredSessionOpenFeedback,
    async () => ({
      kind: 'terminal',
      handle: 'term_here'
    })
  )
  expect(own).toEqual({ kind: 'terminal', handle: 'term_here', environmentId: 'env_server' })
})

it('routes local -> environment opens by local environmentId', () => {
  expect(pairedServerToAsk(pairedFailure('env_b'), { kind: 'local' })).toEqual({
    kind: 'environment',
    environmentId: 'env_b'
  })
  expect(
    pairedServerToAsk(pairedFailure('env_b'), { kind: 'local' }, { allowHop: false })
  ).toBeUndefined()
})

it('routes 2-host boomerang to local when pairedServerRuntimeId matches local runtimeId', () => {
  setLocalRuntimeIdForTests('rt_local')
  paired({ id: 'env_b', name: 'Host B', runtimeId: 'rt_b' })
  expect(
    pairedServerToAsk(pairedFailure('env_a_on_b', 'rt_local'), {
      kind: 'environment',
      environmentId: 'env_b'
    })
  ).toEqual({ kind: 'local' })
})

it('probes local once for legacy servers that return pairedServer without pairedServerRuntimeId', () => {
  paired({ id: 'env_b', name: 'Host B', runtimeId: 'rt_b' })
  expect(
    pairedServerToAsk(pairedFailure('env_a_on_b'), { kind: 'environment', environmentId: 'env_b' })
  ).toEqual({ kind: 'local' })
  expect(
    pairedServerToAsk(
      pairedFailure('env_a_on_b'),
      { kind: 'environment', environmentId: 'env_b' },
      { allowHop: false }
    )
  ).toBeUndefined()
})

it('maps 3-host pairedServerRuntimeId to the matching client environment from catalog or live status', () => {
  setLocalRuntimeIdForTests('rt_local')
  paired(
    { id: 'env_b', name: 'Host B', runtimeId: 'rt_b' },
    { id: 'env_c_on_a', name: 'Host C', runtimeId: 'rt_c' },
    { id: 'env_d_on_a', name: 'Host D', runtimeId: null }
  )
  useAppStore.setState({
    runtimeStatusByEnvironmentId: new Map([
      [
        'env_d_on_a',
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: lookup reads only status.runtimeId.
        { status: { runtimeId: 'rt_d' }, checkedAt: 1 } as unknown as RuntimeEnvironmentStatus
      ]
    ])
  })

  expect(
    pairedServerToAsk(pairedFailure('env_c_on_b', 'rt_c'), {
      kind: 'environment',
      environmentId: 'env_b'
    })
  ).toEqual({ kind: 'environment', environmentId: 'env_c_on_a' })

  expect(
    pairedServerToAsk(pairedFailure('env_d_on_b', 'rt_d'), {
      kind: 'environment',
      environmentId: 'env_b'
    })
  ).toEqual({ kind: 'environment', environmentId: 'env_d_on_a' })
})

it('refuses self-loop when pairedServerRuntimeId resolves back to the original owner', () => {
  setLocalRuntimeIdForTests('rt_local')
  paired(
    { id: 'env_b', name: 'Host B', runtimeId: 'rt_b' },
    { id: 'env_b_dup', name: 'Host B Duplicate', runtimeId: 'rt_b' }
  )
  expect(
    pairedServerToAsk(pairedFailure('env_self', 'rt_b'), {
      kind: 'environment',
      environmentId: 'env_b'
    })
  ).toBeUndefined()
})

it('returns undefined for an unknown pairedServerRuntimeId so caller reports notLocated', () => {
  setLocalRuntimeIdForTests('rt_local')
  paired({ id: 'env_b', name: 'Host B', runtimeId: 'rt_b' })
  expect(
    pairedServerToAsk(pairedFailure('env_unknown_on_b', 'rt_unknown'), {
      kind: 'environment',
      environmentId: 'env_b'
    })
  ).toBeUndefined()
})

it('stamps resolved target on terminal results after cross-host hops', async () => {
  paired(
    { id: 'env_b', name: 'Host B', runtimeId: 'rt_b' },
    { id: 'env_c', name: 'Host C', runtimeId: 'rt_c' }
  )
  const localTerminal = await openOnPairedTarget(
    { kind: 'local' },
    { kind: 'environment', environmentId: 'env_b' },
    pairedFailure('env_a_on_b', 'rt_local'),
    'Worker',
    structuredSessionOpenFeedback,
    async () => ({ kind: 'terminal', handle: 'term_local' }),
    vi.fn()
  )
  expect(localTerminal).toEqual({
    kind: 'terminal',
    handle: 'term_local',
    target: { kind: 'local' }
  })

  const thirdHostTerminal = await openOnPairedTarget(
    { kind: 'environment', environmentId: 'env_c' },
    { kind: 'environment', environmentId: 'env_b' },
    pairedFailure('env_c_on_b', 'rt_c'),
    'Worker',
    structuredSessionOpenFeedback,
    async () => ({ kind: 'terminal', handle: 'term_c' }),
    vi.fn()
  )
  expect(thirdHostTerminal).toEqual({
    kind: 'terminal',
    handle: 'term_c',
    environmentId: 'env_c',
    target: { kind: 'environment', environmentId: 'env_c' }
  })
})
