import type { IPty } from 'node-pty'
import { getActiveWindowsAgentAffinityMask } from './windows-cpu-affinity'
import { applyWindowsProcessAffinityMask, WindowsProcessJob } from './windows-process-job'

type WindowsPtySession = { windowsAgentSession?: boolean; windowsAffinityMask?: string | null }

export function windowsPtyIsolation(options: WindowsPtySession): {
  killOnJobClose?: boolean
  allowBreakaway?: boolean
  affinityMask?: string
} {
  if (process.platform !== 'win32') {
    return {}
  }
  // Interactive shells keep ConPTY breakaway and explicit tab disposal without agent limits.
  if (!options.windowsAgentSession) {
    return { killOnJobClose: false }
  }
  const mask =
    options.windowsAffinityMask === undefined
      ? getActiveWindowsAgentAffinityMask()
      : options.windowsAffinityMask
  return {
    killOnJobClose: true,
    allowBreakaway: false,
    ...(typeof mask === 'string' && /^0x[0-9a-f]{1,16}$/i.test(mask) ? { affinityMask: mask } : {})
  }
}

export function isolateNodePty(
  proc: Pick<IPty, 'pid' | 'onExit'>,
  options: WindowsPtySession
): void {
  const { killOnJobClose, affinityMask } = windowsPtyIsolation(options)
  if (!killOnJobClose || !proc.pid) {
    return
  }
  const job = WindowsProcessJob.create({ killOnClose: true, allowBreakaway: false, affinityMask })
  if (job) {
    if (job.assign(proc.pid).assigned) {
      proc.onExit(() => job.close())
      return
    }
    job.close()
  }
  if (affinityMask) {
    applyWindowsProcessAffinityMask(proc.pid, affinityMask)
  }
}
