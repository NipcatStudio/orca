import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as WindowsCpuAffinityModule from '../../windows/windows-cpu-affinity'
import type * as WindowsProcessJobModule from '../../windows/windows-process-job'

const calls = vi.hoisted(() => ({
  getActiveWindowsAgentAffinityMask: vi.fn<() => string | null>(() => '0xfff000'),
  applyWindowsProcessAffinityMask: vi.fn(() => true),
  nodePtySpawn: vi.fn(() => ({ pid: 3344 }))
}))

vi.mock('../../windows/windows-cpu-affinity', async (importOriginal) => {
  const actual = await importOriginal<typeof WindowsCpuAffinityModule>()
  return {
    ...actual,
    getActiveWindowsAgentAffinityMask: calls.getActiveWindowsAgentAffinityMask
  }
})
vi.mock('../../windows/windows-process-job', async (importOriginal) => {
  const actual = await importOriginal<typeof WindowsProcessJobModule>()
  return {
    ...actual,
    WindowsProcessJob: { create: () => null },
    applyWindowsProcessAffinityMask: calls.applyWindowsProcessAffinityMask
  }
})
vi.mock('node-pty', () => ({ spawn: calls.nodePtySpawn }))

import { spawnNodePtyFallback } from './node-pty-fallback'
import type { RustPtyBridgeTransport } from './rust-pty-handle'
import type { RustPtyRpcChannel } from './rust-pty-rpc-channel'
import { spawnRustPtyOverRpc } from './rust-pty-spawn-rpc'

const originalPlatform = process.platform

function stubWin32(): void {
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
}

function makeTransport(): RustPtyBridgeTransport {
  return {
    isClosed: () => false,
    writePty: () => {},
    fencedWritePty: () => {},
    sendControl: () => {},
    callControl: async () => ({}),
    unregisterHandle: () => {}
  }
}

async function captureRpcSpawnPayload(
  windowsAffinityMask: string | null | undefined,
  windowsAgentSession = true
): Promise<Record<string, unknown>> {
  const spawnCommand: Record<string, unknown>[] = []
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: spawnRustPtyOverRpc only calls rpc.call with the spawn command in this test.
  const rpc = {
    call: vi.fn(async (command: Record<string, unknown>) => {
      spawnCommand.push(command)
      return { pid: 6789 }
    })
  } as unknown as RustPtyRpcChannel
  await spawnRustPtyOverRpc({
    ptyId: 1,
    file: 'pwsh.exe',
    args: [],
    options: {
      cols: 80,
      rows: 24,
      windowsAgentSession,
      ...(windowsAffinityMask !== undefined ? { windowsAffinityMask } : {})
    },
    conptyDllPathPromise: Promise.resolve(undefined),
    isClosed: () => false,
    rpc,
    transport: makeTransport(),
    earlyEvents: new Map(),
    handles: new Map()
  })
  const payload = spawnCommand[0]
  if (!payload) {
    throw new Error('expected a spawn RPC command')
  }
  return payload
}

describe('Windows CPU affinity propagation on the Rust PTY host path', () => {
  beforeEach(() => {
    stubWin32()
    calls.getActiveWindowsAgentAffinityMask.mockReset()
    calls.getActiveWindowsAgentAffinityMask.mockReturnValue('0xfff000')
    calls.applyWindowsProcessAffinityMask.mockReset()
    calls.applyWindowsProcessAffinityMask.mockReturnValue(true)
    calls.nodePtySpawn.mockReset()
    calls.nodePtySpawn.mockReturnValue({ pid: 3344 })
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    vi.restoreAllMocks()
  })

  it('sends an explicit string mask in the Rust spawn payload', async () => {
    const payload = await captureRpcSpawnPayload('0xf000')
    expect(payload).toMatchObject({
      affinityMask: '0xf000',
      killOnJobClose: true,
      allowBreakaway: false
    })
  })

  it('treats explicit null as disabled and does not fall back to the default mask', async () => {
    const payload = await captureRpcSpawnPayload(null)
    expect('affinityMask' in payload).toBe(false)
    expect(calls.getActiveWindowsAgentAffinityMask).not.toHaveBeenCalled()
  })

  it('keeps hand-opened shells unrestricted even when a stale mask is supplied', async () => {
    const payload = await captureRpcSpawnPayload('0xffff0000', false)
    expect(payload.killOnJobClose).toBe(false)
    expect(payload).not.toHaveProperty('affinityMask')
    expect(payload).not.toHaveProperty('allowBreakaway')
  })

  it('falls back to the resolved active mask when the field is absent', async () => {
    const payload = await captureRpcSpawnPayload(undefined)
    expect(payload.affinityMask).toBe('0xfff000')
  })

  it('applies the explicit mask to node-pty fallback processes', async () => {
    await spawnNodePtyFallback('pwsh.exe', [], {
      cols: 80,
      rows: 24,
      windowsAgentSession: true,
      windowsAffinityMask: '0xf000'
    })
    expect(calls.applyWindowsProcessAffinityMask).toHaveBeenCalledWith(3344, '0xf000')
  })

  it('does not fall back to auto affinity for explicit null on node-pty fallback', async () => {
    await spawnNodePtyFallback('pwsh.exe', [], {
      cols: 80,
      rows: 24,
      windowsAgentSession: true,
      windowsAffinityMask: null
    })
    expect(calls.applyWindowsProcessAffinityMask).not.toHaveBeenCalled()
    expect(calls.getActiveWindowsAgentAffinityMask).not.toHaveBeenCalled()
  })
})
