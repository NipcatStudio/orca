import { ChildProcess } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { _setWindowsTaskkillLauncherForTests } from './windows-tree-kill'
import {
  createWindowsIsolationGroup,
  setWindowsProcessIsolator,
  type WindowsProcessIsolationHandle
} from './windows-process-isolator'

class FakeChild extends ChildProcess {
  override pid: number | undefined = undefined
  override exitCode: number | null = null
  override kill = vi.fn(() => true)

  markSpawned(pid: number): void {
    this.pid = pid
    this.emit('spawn')
  }

  markClosed(): void {
    this.emit('close', 0, null)
  }
}

class FakeTaskkill extends ChildProcess {
  override kill = vi.fn(() => true)
}

function makeHandle(
  overrides: Partial<WindowsProcessIsolationHandle> = {}
): WindowsProcessIsolationHandle {
  return {
    assigned: true,
    affinityApplied: false,
    terminate: vi.fn(() => true),
    release: vi.fn(() => true),
    close: vi.fn(),
    ...overrides
  }
}

describe('createWindowsIsolationGroup', () => {
  const originalPlatform = process.platform
  const taskkillPids: number[] = []

  function stubTaskkill(exitCode: number): void {
    _setWindowsTaskkillLauncherForTests((rootPid) => {
      taskkillPids.push(rootPid)
      const taskkill = new FakeTaskkill()
      queueMicrotask(() => taskkill.emit('close', exitCode))
      return taskkill
    })
  }

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    taskkillPids.length = 0
  })

  afterEach(() => {
    _setWindowsTaskkillLauncherForTests(null)
    setWindowsProcessIsolator(null)
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    vi.restoreAllMocks()
  })

  it('skips async children detached from isolation', () => {
    const child = new FakeChild()
    const isolator = vi.fn(() => makeHandle())
    setWindowsProcessIsolator(isolator)

    expect(
      createWindowsIsolationGroup(child, { program: 'agent.exe', detached: true }, vi.fn())
    ).toBeUndefined()
    child.markSpawned(1001)
    expect(isolator).not.toHaveBeenCalled()
  })

  it('reports verified termination once when job termination succeeds', async () => {
    const child = new FakeChild()
    child.pid = 4242
    const onTerminated = vi.fn()
    const handle = makeHandle({ terminate: vi.fn(() => true) })
    setWindowsProcessIsolator(() => handle)

    const group = createWindowsIsolationGroup(
      child,
      { program: 'agent.exe', windowsIsolation: true },
      onTerminated
    )!
    await expect(group.stop()).resolves.toBe(true)
    group.close()

    expect(handle.terminate).toHaveBeenCalledTimes(1)
    expect(onTerminated).toHaveBeenCalledTimes(1)
  })

  it('falls back to tree termination without fabricating verification when job termination fails', async () => {
    stubTaskkill(128)
    const child = new FakeChild()
    child.pid = 4243
    const onTerminated = vi.fn()
    const handle = makeHandle({ terminate: vi.fn(() => false) })
    setWindowsProcessIsolator(() => handle)

    const group = createWindowsIsolationGroup(
      child,
      { program: 'agent.exe', windowsIsolation: true },
      onTerminated
    )!
    await expect(group.stop()).resolves.toBe(false)
    child.markClosed()
    group.close()

    expect(taskkillPids).toEqual([4243])
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(onTerminated).not.toHaveBeenCalled()
  })

  it('falls back after async bind failure and verifies only when the tree kill succeeds', async () => {
    stubTaskkill(0)
    const child = new FakeChild()
    const onTerminated = vi.fn()
    setWindowsProcessIsolator(() => null)

    const group = createWindowsIsolationGroup(
      child,
      { program: 'agent.exe', windowsIsolation: true },
      onTerminated
    )!
    child.markSpawned(4244)
    await expect(group.stop()).resolves.toBe(true)
    group.close()

    expect(taskkillPids).toEqual([4244])
    expect(onTerminated).toHaveBeenCalledTimes(1)
  })

  it('does not report verification after an unverified async bind failure fallback', async () => {
    stubTaskkill(128)
    const child = new FakeChild()
    const onTerminated = vi.fn()
    setWindowsProcessIsolator(() => null)

    const group = createWindowsIsolationGroup(
      child,
      { program: 'agent.exe', windowsIsolation: true },
      onTerminated
    )!
    child.markSpawned(4245)
    await expect(group.stop()).resolves.toBe(false)
    group.close()

    expect(taskkillPids).toEqual([4245])
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(onTerminated).not.toHaveBeenCalled()
  })

  it.each([
    [false, 'release'],
    [true, 'close']
  ] as const)(
    'reports normal close once and %s killOnClose uses %s',
    (killOnClose, expectedCall) => {
      const child = new FakeChild()
      child.pid = 4246
      const onTerminated = vi.fn()
      const handle = makeHandle()
      setWindowsProcessIsolator(() => handle)

      const group = createWindowsIsolationGroup(
        child,
        { program: 'agent.exe', windowsIsolation: { killOnClose } },
        onTerminated
      )!
      group.close()

      expect(handle[expectedCall]).toHaveBeenCalledTimes(1)
      expect(handle.release).toHaveBeenCalledTimes(expectedCall === 'release' ? 1 : 0)
      expect(handle.close).toHaveBeenCalledTimes(expectedCall === 'close' ? 1 : 0)
      expect(onTerminated).toHaveBeenCalledTimes(1)
    }
  )
})
