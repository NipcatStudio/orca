import { loadWindowsSecurityAsync } from '../../shared/secure-storage/windows-security-addon'
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { runProcess } from '@orca/process-host'
import { setWindowsProcessIsolator } from '@orca/process-host/windows-process-isolator'
import { createWindowsProcessIsolator } from '../startup/windows-startup/windows-process-isolator'
import {
  detectWindowsCpuTopology,
  affinityMaskToCpuIndices,
  resolveWindowsCpuAffinity
} from './windows-cpu-affinity'
import {
  applyWindowsProcessAffinityMask,
  readWindowsProcessAffinityMask,
  WindowsProcessJob
} from './windows-process-job'

const describeWindows = process.platform === 'win32' ? describe : describe.skip

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM'
  }
}

async function expectPidExit(pid: number): Promise<void> {
  await expect.poll(() => isPidAlive(pid), { timeout: 5000 }).toBe(false)
}

async function readLineFromStdout(child: ReturnType<typeof spawn>): Promise<string> {
  const lines = createInterface({ input: child.stdout! })
  for await (const line of lines) {
    return line
  }
  throw new Error('Parent exited without reporting a descendant')
}

const SLEEP_SCRIPT = 'setInterval(() => {}, 60000);'

const SPAWN_DESCENDANT = `
  const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(SLEEP_SCRIPT)}], {
    detached: true, stdio: 'ignore', windowsHide: true
  })
  child.unref()
  console.log(child.pid)
`

function startParent(job: WindowsProcessJob, script = SPAWN_DESCENDANT) {
  const parent = spawn(
    process.execPath,
    [
      '-e',
      `
    process.stdin.once('data', () => { ${script} })
    process.stdin.resume()
  `
    ],
    { windowsHide: true }
  )
  try {
    const assigned = job.assign(parent.pid!)
    expect(assigned.assigned).toBe(true)
    expect(job.holds(parent.pid!)).toBe(true)
    return { parent, assigned }
  } catch (error) {
    parent.kill()
    throw error
  }
}

async function spawnDescendant(parent: ReturnType<typeof spawn>): Promise<number> {
  const line = readLineFromStdout(parent)
  parent.stdin!.write('spawn')
  const pid = Number(await line)
  expect(pid).toBeGreaterThan(0)
  return pid
}

describeWindows('Windows Job Object & CCD Affinity integration', () => {
  beforeAll(async () => {
    await loadWindowsSecurityAsync()
  })

  afterEach(() => {
    setWindowsProcessIsolator(null)
  })

  it('kills parent and child tree when KILL_ON_JOB_CLOSE handle is closed', async () => {
    const job = WindowsProcessJob.create({ killOnClose: true, allowBreakaway: false })
    expect(job).not.toBeNull()

    try {
      const { parent } = startParent(job!)
      const parentPid = parent.pid!
      const childPid = await spawnDescendant(parent)
      expect(isPidAlive(parentPid)).toBe(true)
      expect(isPidAlive(childPid)).toBe(true)
      expect(job!.holds(parentPid)).toBe(true)
      expect(job!.holds(childPid)).toBe(true)

      // Close the job handle directly (no TerminateJobObject, no taskkill) -> kernel kills the tree.
      expect(job!.close()).toBe(true)

      await expectPidExit(parentPid)
      await expectPidExit(childPid)
    } finally {
      job?.terminate()
    }
  })

  it('withholds tree proof when a descendant predates Job assignment', async () => {
    const cleanup = WindowsProcessJob.create()!
    const isolation = WindowsProcessJob.create()!
    const verified = vi.fn()
    try {
      const { parent } = startParent(cleanup, SPAWN_DESCENDANT + SLEEP_SCRIPT)
      const earlyPid = await spawnDescendant(parent)
      expect(cleanup.holds(earlyPid)).toBe(true)
      setWindowsProcessIsolator((child) => {
        isolation.assign(child.pid!)
        return isolation
      })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const pending = runProcess({
        program: process.execPath,
        launch: () => ({ child: parent, withdrawPendingLaunch: () => {} }),
        timeoutMs: 30000,
        onTreeTerminationVerified: verified
      })
      expect(isolation.holds(parent.pid!)).toBe(true)
      expect(isolation.holds(earlyPid)).toBe(false)
      vi.advanceTimersByTime(30000)
      expect((await pending).timedOut).toBe(true)
      vi.useRealTimers()
      await expectPidExit(parent.pid!)
      expect(isPidAlive(earlyPid)).toBe(true)
      expect(verified).not.toHaveBeenCalled()
      expect(cleanup.terminate()).toBe(true)
      await expectPidExit(earlyPid)
    } finally {
      vi.useRealTimers()
      isolation.terminate()
      cleanup.terminate()
    }
  })

  it('terminates an acknowledged descendant on runProcess timeout', async () => {
    const cleanup = WindowsProcessJob.create()!
    const isolate = createWindowsProcessIsolator()
    let assigned = false
    setWindowsProcessIsolator((child, spec) => {
      const handle = isolate(child, spec)
      assigned = handle?.assigned === true
      return handle
    })
    try {
      const { parent } = startParent(cleanup, SPAWN_DESCENDANT + SLEEP_SCRIPT)
      const line = readLineFromStdout(parent)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const pending = runProcess({
        program: process.execPath,
        launch: () => ({ child: parent, withdrawPendingLaunch: () => {} }),
        input: 'spawn',
        timeoutMs: 30000
      })
      expect(assigned).toBe(true)
      const childPid = Number(await line)
      expect(cleanup.holds(childPid)).toBe(true)
      vi.advanceTimersByTime(30000)
      expect((await pending).timedOut).toBe(true)
      vi.useRealTimers()
      await expectPidExit(parent.pid!)
      await expectPidExit(childPid)
    } finally {
      vi.useRealTimers()
      cleanup.terminate()
    }
  })

  it('reaps orphaned grandchild after parent exits early', async () => {
    const job = WindowsProcessJob.create()!
    try {
      const { parent } = startParent(job)
      const orphanPid = await spawnDescendant(parent)
      parent.stdin.end()

      // Parent exits cleanly, leaving grandchild orphaned.
      await expectPidExit(parent.pid!)
      expect(isPidAlive(orphanPid)).toBe(true)
      expect(job!.holds(orphanPid)).toBe(true)

      // Terminating the job reaps the orphan even though its parent PID is already gone.
      expect(job!.terminate()).toBe(true)
      await expectPidExit(orphanPid)
    } finally {
      job?.terminate()
    }
  })

  it('prevents CREATE_BREAKAWAY_FROM_JOB escape when allowBreakaway is false', async () => {
    const job = WindowsProcessJob.create({ killOnClose: true, allowBreakaway: false })
    expect(job).not.toBeNull()
    const securityModulePath = resolve(__dirname, '../../../native/windows-security')

    try {
      const { parent } = startParent(
        job!,
        `const sec = require(${JSON.stringify(securityModulePath)});
         const cmd = '"' + process.execPath + '" -e "${SLEEP_SCRIPT}"';
         const env = 'SYSTEMROOT=' + (process.env.SYSTEMROOT || process.env.WINDIR || '') + '\\0\\0';
         const res = sec.spawnDetachedIsolated(process.execPath, cmd, '', env, () => {});
         console.log(JSON.stringify(res));
      `
      )
      const reply = readLineFromStdout(parent)
      parent.stdin.write('spawn')
      const line = await reply
      const spawned: { pid: number; breakawayDenied: boolean } = JSON.parse(line)
      expect(spawned.breakawayDenied).toBe(true)
      expect(isPidAlive(spawned.pid)).toBe(true)
      expect(job!.holds(spawned.pid)).toBe(true)

      expect(job!.terminate()).toBe(true)
      await expectPidExit(parent.pid!)
      await expectPidExit(spawned.pid)
    } finally {
      job?.terminate()
    }
  })

  it('supports Windows 8+ nested jobs without killing outer job members', async () => {
    const outerJob = WindowsProcessJob.create({ killOnClose: true, allowBreakaway: false })
    const innerJob = WindowsProcessJob.create({ killOnClose: true, allowBreakaway: false })
    expect(outerJob).not.toBeNull()
    expect(innerJob).not.toBeNull()

    try {
      const { parent: outerChild } = startParent(outerJob!)
      const innerPid = await spawnDescendant(outerChild)
      expect(outerJob!.holds(innerPid)).toBe(true)

      // Assign the grandchild to an independent nested inner job.
      expect(innerJob!.assign(innerPid).assigned).toBe(true)
      expect(innerJob!.holds(innerPid)).toBe(true)

      // Closing the inner job kills only the inner process; the outer parent remains alive.
      expect(innerJob!.close()).toBe(true)
      await expectPidExit(innerPid)
      expect(isPidAlive(outerChild.pid!)).toBe(true)

      expect(outerJob!.terminate()).toBe(true)
      await expectPidExit(outerChild.pid!)
    } finally {
      innerJob?.terminate()
      outerJob?.terminate()
    }
  })

  it('detects real host CPU topology and enforces affinity on child and grandchild processes', async () => {
    const topology = detectWindowsCpuTopology()
    expect(topology).not.toBeNull()
    expect(topology!.groupCount).toBeGreaterThanOrEqual(1)
    expect(topology!.totalLogicalProcessors).toBeGreaterThanOrEqual(1)
    const autoResolved = resolveWindowsCpuAffinity(topology!, { mode: 'auto-non-ccd0' })
    const available = BigInt(topology!.processAffinityMask) & BigInt(topology!.systemAffinityMask)
    if (topology!.groupCount > 1 || available === 0n) {
      expect(autoResolved.mask).toBeNull()
      return
    }
    if (autoResolved.mask) {
      expect(BigInt(autoResolved.mask) & 1n).toBe(0n)
    }
    const highestBit = 1n << BigInt(affinityMaskToCpuIndices(available).at(-1)!)
    const targetMask = autoResolved.mask ?? `0x${highestBit.toString(16)}`
    expect(
      resolveWindowsCpuAffinity(topology!, { mode: 'custom-mask', customMask: targetMask }).mask
    ).toBe(targetMask)

    const job = WindowsProcessJob.create({
      killOnClose: true,
      allowBreakaway: false,
      affinityMask: targetMask
    })
    expect(job).not.toBeNull()

    try {
      const { parent, assigned } = startParent(job!)
      const parentPid = parent.pid!
      const grandPid = await spawnDescendant(parent)
      expect(assigned.affinityScope).toBe('job')
      expect(assigned.effectiveMask).toBe(targetMask)
      const parentAffinity = readWindowsProcessAffinityMask(parentPid)
      const grandAffinity = readWindowsProcessAffinityMask(grandPid)
      expect(parentAffinity?.processMask).toBe(targetMask)
      expect(grandAffinity?.processMask).toBe(targetMask)

      expect(job!.terminate()).toBe(true)
      await expectPidExit(parentPid)
      await expectPidExit(grandPid)
    } finally {
      job?.terminate()
    }
  })

  it('keeps KILL_ON_JOB_CLOSE intact when nested inside an outer job with conflicting affinity (P0-2)', async () => {
    const topology = detectWindowsCpuTopology()!
    const [a, b] = affinityMaskToCpuIndices(
      BigInt(topology.processAffinityMask) & BigInt(topology.systemAffinityMask)
    )
    if (topology.groupCount !== 1 || a === undefined || b === undefined) {
      return
    }
    const first = `0x${(1n << BigInt(a)).toString(16)}`
    const second = `0x${(1n << BigInt(b)).toString(16)}`
    const outerJob = WindowsProcessJob.create({
      killOnClose: true,
      allowBreakaway: false,
      affinityMask: first
    })
    const innerJob = WindowsProcessJob.create({
      killOnClose: true,
      allowBreakaway: false,
      affinityMask: second
    })
    expect(outerJob).not.toBeNull()
    expect(innerJob).not.toBeNull()

    const child = spawn(process.execPath, ['-e', SLEEP_SCRIPT], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore']
    })

    try {
      expect(child.pid).toBeDefined()
      const outerRes = outerJob!.assign(child.pid!)
      expect(outerRes.assigned).toBe(true)
      expect(outerRes.affinityApplied).toBe(true)

      const innerRes = innerJob!.assign(child.pid!)
      expect(innerRes.assigned).toBe(true)
      expect(innerRes.affinityScope).toBe('none')
      expect(innerRes.affinityApplied).toBe(false)
      expect(innerRes.effectiveMask).toBe(first)
      expect(innerJob!.holds(child.pid!)).toBe(true)
      expect(readWindowsProcessAffinityMask(child.pid!)?.processMask).toBe(first)

      // Closing the inner job handle directly kills the child via KILL_ON_JOB_CLOSE.
      expect(innerJob!.close()).toBe(true)
      await expectPidExit(child.pid!)
    } finally {
      innerJob?.terminate()
      outerJob?.terminate()
    }
  })

  it('keeps generic commands on the host CPU set even with a configured agent mask', async () => {
    const topology = detectWindowsCpuTopology()!
    if (topology.groupCount !== 1) {
      return
    }
    const available = BigInt(topology.processAffinityMask)
    if (!available || (available & (available - 1n)) === 0n) {
      return
    }
    const mask = `0x${(available & -available).toString(16)}`
    setWindowsProcessIsolator(createWindowsProcessIsolator({ resolveAffinityMask: () => mask }))
    const security = resolve(__dirname, '../../../native/windows-security')
    const result = await runProcess({
      program: process.execPath,
      args: [
        '-e',
        `console.log(require(${JSON.stringify(security)}).getProcessAffinityMask().processMask)`
      ]
    })
    expect(result.stdout.trim()).toBe(topology.processAffinityMask)
  })

  it('reports only root exit when runProcess preserves a live descendant', async () => {
    setWindowsProcessIsolator(createWindowsProcessIsolator({ resolveAffinityMask: () => null }))

    const cleanup = WindowsProcessJob.create()!
    const terminated = vi.fn()
    const verified = vi.fn()
    try {
      const { parent } = startParent(cleanup)
      const result = await runProcess({
        program: process.execPath,
        launch: () => ({ child: parent, withdrawPendingLaunch: () => {} }),
        input: 'spawn',
        onChildTerminated: terminated,
        onTreeTerminationVerified: verified
      })
      expect(result.code).toBe(0)
      const descendant = Number(result.stdout)
      expect(cleanup.holds(descendant)).toBe(true)
      expect(isPidAlive(descendant)).toBe(true)
      expect(terminated).toHaveBeenCalledOnce()
      expect(verified).not.toHaveBeenCalled()
      expect(cleanup.terminate()).toBe(true)
      await expectPidExit(descendant)
    } finally {
      cleanup.terminate()
    }
  })

  it('protects a pending release from both terminate and close', async () => {
    const security = await loadWindowsSecurityAsync()
    if ('error' in security) {
      throw new Error(security.error)
    }
    const job = WindowsProcessJob.create()!
    const release = vi.spyOn(security.addon, 'releaseProcessJob').mockReturnValueOnce(false)
    try {
      expect(job.release()).toBe(false)
      expect(job.terminate()).toBe(false)
      expect(job.close()).toBe(false)
      expect(job.terminated).toBe(false)
      expect(job.release()).toBe(true)
    } finally {
      release.mockRestore()
      job.release()
    }
  })

  it('rejects negative or whitespace affinity strings at the native boundary (P2-2)', () => {
    expect(applyWindowsProcessAffinityMask(process.pid, '-1')).toBe(false)
    expect(applyWindowsProcessAffinityMask(process.pid, ' 0x1')).toBe(false)
    expect(applyWindowsProcessAffinityMask(process.pid, '+1')).toBe(false)
  })
})
