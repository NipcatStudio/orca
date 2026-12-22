import { loadWindowsSecurityAsync } from '../../../shared/secure-storage/windows-security-addon'
import {
  setWindowsProcessIsolator,
  type WindowsProcessIsolationHandle,
  type WindowsProcessIsolator
} from '@orca/process-host/windows-process-isolator'
import { getActiveWindowsAgentAffinityMask } from '../../windows/windows-cpu-affinity'
import { isWindowsProcessJobAvailable, WindowsProcessJob } from '../../windows/windows-process-job'

export function createWindowsProcessIsolator(options?: {
  log?: (event: string, details?: Record<string, unknown>) => void
  resolveAffinityMask?: () => string | null
}): WindowsProcessIsolator {
  const resolveAffinityMask = options?.resolveAffinityMask ?? getActiveWindowsAgentAffinityMask
  return (child, spec): WindowsProcessIsolationHandle | null => {
    const pid = child.pid
    if (pid === undefined || pid <= 0) {
      return null
    }
    const isoOpts = typeof spec.windowsIsolation === 'object' ? spec.windowsIsolation : undefined
    const wantAffinity = isoOpts?.affinity === true
    const affinityMask = wantAffinity ? resolveAffinityMask() : null
    const job = WindowsProcessJob.create({
      killOnClose: true,
      // Generic runProcess defaults to allowBreakaway: true so MSIX/Store execution aliases
      // (python.exe, winget.exe, wt.exe) keep working; controlled callers opt into allowBreakaway: false.
      allowBreakaway: isoOpts?.allowBreakaway ?? true,
      affinityMask,
      log: options?.log
    })
    if (!job) {
      return null
    }
    const result = job.assign(pid)
    if (!result.assigned) {
      // Do not keep an empty job handle around if assignment was rejected by an outer job.
      job.close()
      return null
    }
    return {
      get assigned() {
        return job.assigned
      },
      get affinityApplied() {
        return job.affinityApplied
      },
      terminate: () => job.terminate(),
      release: () => job.release(),
      close: () => {
        job.close()
      }
    }
  }
}

/** Installs the native Windows Job Object + CCD affinity isolator into @orca/process-host. */
export function installWindowsProcessIsolator(
  platform: NodeJS.Platform = process.platform,
  log?: (event: string, details?: Record<string, unknown>) => void
): boolean {
  if (platform !== 'win32') {
    return false
  }
  if (!isWindowsProcessJobAvailable(platform)) {
    log?.('windows-process-isolator-unavailable', { reason: 'addon-missing-or-stale' })
    return false
  }
  setWindowsProcessIsolator(createWindowsProcessIsolator({ log }))
  return true
}

export async function prepareWindowsProcessIsolator(
  log?: (event: string, details?: Record<string, unknown>) => void
): Promise<void> {
  if (process.platform === 'win32') {
    await loadWindowsSecurityAsync()
    installWindowsProcessIsolator(process.platform, log)
  }
}
