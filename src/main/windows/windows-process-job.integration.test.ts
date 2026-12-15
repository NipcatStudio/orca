import { loadWindowsSecurityAsync } from '../../shared/secure-storage/windows-security-addon'
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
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

async function readLineFromStdout(
  child: ReturnType<typeof spawn>,
  timeoutMs = 5_000
): Promise<string> {
  return new Promise<string>((resolveLine, rejectLine) => {
    let buffer = ''
    const timer = setTimeout(() => {
      cleanup()
      rejectLine(
        new Error(`Timed out waiting for child stdout line (got: ${JSON.stringify(buffer)})`)
      )
    }, timeoutMs)
    const onData = (chunk: Buffer | string): void => {
      buffer += chunk.toString()
      const idx = buffer.indexOf('\n')
      if (idx !== -1) {
        cleanup()
        resolveLine(buffer.slice(0, idx).trim())
      }
    }
    const onError = (err: Error): void => {
      cleanup()
      rejectLine(err)
    }
    const cleanup = (): void => {
      clearTimeout(timer)
      child.stdout?.off('data', onData)
      child.off('error', onError)
    }
    child.stdout?.on('data', onData)
    child.once('error', onError)
  })
}

const SLEEP_SCRIPT = 'setTimeout(() => {}, 60000);'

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

    const parent = spawn(
      process.execPath,
      [
        '-e',
        `const { spawn } = require('node:child_process');
         const grand = spawn(process.execPath, ['-e', ${JSON.stringify(SLEEP_SCRIPT)}], { stdio: 'ignore',windowsHide:true });
         console.log(JSON.stringify({ parentPid: process.pid, childPid: grand.pid }));
         setTimeout(() => {}, 60000);`
      ],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
    )

    try {
      expect(parent.pid).toBeDefined()
      const assigned = job!.assign(parent.pid!)
      expect(assigned.assigned).toBe(true)

      const line = await readLineFromStdout(parent)
      const { parentPid, childPid }: { parentPid: number; childPid: number } = JSON.parse(line)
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

  it('terminates child and grandchild tree on runProcess timeout via Windows isolator', async () => {
    setWindowsProcessIsolator(createWindowsProcessIsolator({ resolveAffinityMask: () => null }))

    let reportedChildPid: number | null = null
    const result = await runProcess({
      program: process.execPath,
      args: [
        '-e',
        `const { spawn } = require('node:child_process');
         const grand = spawn(process.execPath, ['-e', ${JSON.stringify(SLEEP_SCRIPT)}], { stdio: 'ignore',windowsHide:true });
         process.stderr.write(String(grand.pid) + '\\n');
         setTimeout(() => {}, 60000);`
      ],
      timeoutMs: 600,
      onStderr: (chunk) => {
        const parsed = Number(chunk.toString().trim())
        if (Number.isInteger(parsed) && parsed > 0) {
          reportedChildPid = parsed
        }
      }
    })

    expect(result.timedOut).toBe(true)
    expect(reportedChildPid).not.toBeNull()
    await expectPidExit(reportedChildPid!)
  })

  it('reaps orphaned grandchild after parent exits early', async () => {
    const job = WindowsProcessJob.create({ killOnClose: true, allowBreakaway: false })
    expect(job).not.toBeNull()

    const parent = spawn(
      process.execPath,
      [
        '-e',
        `const { spawn } = require('node:child_process');
         const orphan = spawn(process.execPath, ['-e', ${JSON.stringify(SLEEP_SCRIPT)}], {
           detached: true,
           stdio: 'ignore'
         });
         orphan.unref();
         console.log(String(orphan.pid));
         process.exit(0);`
      ],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
    )

    try {
      expect(job!.assign(parent.pid!).assigned).toBe(true)
      const orphanPid = Number(await readLineFromStdout(parent))
      expect(orphanPid).toBeGreaterThan(0)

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

    const parent = spawn(
      process.execPath,
      [
        '-e',
        `const sec = require(${JSON.stringify(securityModulePath)});
         const cmd = '"' + process.execPath + '" -e "${SLEEP_SCRIPT}"';
         const env = 'SYSTEMROOT=' + (process.env.SYSTEMROOT || 'C:\\\\Windows') + '\\0\\0';
         const res = sec.spawnDetachedIsolated(process.execPath, cmd, '', env, () => {});
         console.log(JSON.stringify(res));
         setTimeout(() => {}, 60000);`
      ],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
    )

    try {
      expect(job!.assign(parent.pid!).assigned).toBe(true)
      const line = await readLineFromStdout(parent)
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

    const outerChild = spawn(
      process.execPath,
      [
        '-e',
        `const { spawn } = require('node:child_process');
         const inner = spawn(process.execPath, ['-e', ${JSON.stringify(SLEEP_SCRIPT)}], { stdio: 'ignore',windowsHide:true });
         console.log(String(inner.pid));
         setTimeout(() => {}, 60000);`
      ],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
    )

    try {
      expect(outerJob!.assign(outerChild.pid!).assigned).toBe(true)
      const innerPid = Number(await readLineFromStdout(outerChild))
      expect(innerPid).toBeGreaterThan(0)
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

    const parent = spawn(
      process.execPath,
      [
        '-e',
        `const { spawn } = require('node:child_process');
         setTimeout(() => {
           const grand = spawn(process.execPath, ['-e', ${JSON.stringify(SLEEP_SCRIPT)}], { stdio: 'ignore',windowsHide:true });
           console.log(JSON.stringify({ parentPid: process.pid, grandPid: grand.pid }));
         }, 150);
         setTimeout(() => {}, 60000);`
      ],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
    )

    try {
      const assigned = job!.assign(parent.pid!)
      expect(assigned.assigned).toBe(true)

      const line = await readLineFromStdout(parent)
      const { parentPid, grandPid }: { parentPid: number; grandPid: number } = JSON.parse(line)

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

    let childTerminatedCount = 0
    let treeVerifiedCount = 0
    const result = await runProcess({
      program: process.execPath,
      args: [
        '-e',
        `const child = require('node:child_process').spawn(process.execPath, ['-e','setTimeout(()=>{},1500)'], {stdio:'ignore',windowsHide:true,detached:true}); child.unref();console.log(child.pid)`
      ],
      onChildTerminated: () => {
        childTerminatedCount += 1
      },
      onTreeTerminationVerified: () => {
        treeVerifiedCount += 1
      }
    })

    expect(result.code).toBe(0)
    expect(isPidAlive(Number(result.stdout))).toBe(true)
    expect(childTerminatedCount).toBe(1)
    expect(treeVerifiedCount).toBe(0)
  })

  it('rejects negative or whitespace affinity strings at the native boundary (P2-2)', () => {
    expect(applyWindowsProcessAffinityMask(process.pid, '-1')).toBe(false)
    expect(applyWindowsProcessAffinityMask(process.pid, ' 0x1')).toBe(false)
    expect(applyWindowsProcessAffinityMask(process.pid, '+1')).toBe(false)
  })
})
