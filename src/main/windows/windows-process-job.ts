import { releaseWindowsIsolation } from '@orca/process-host/windows-process-isolator'
import type {
  WindowsJobAssignResult,
  WindowsProcessAffinityMask,
  WindowsProcessJob as NativeWindowsProcessJob
} from '@orca/windows-security'
import {
  loadedWindowsSecurity,
  type WindowsSecurityAddon
} from '../../shared/secure-storage/windows-security-addon'

export type WindowsProcessJobCreateOptions = {
  killOnClose?: boolean
  /** Default false: prevents descendants from escaping job/affinity via CREATE_BREAKAWAY_FROM_JOB. */
  allowBreakaway?: boolean
  affinityMask?: string | null
  activeProcessLimit?: number | null
  log?: (event: string, details?: Record<string, unknown>) => void
}

type NativeJobApi = Pick<
  WindowsSecurityAddon,
  | 'createProcessJob'
  | 'assignProcessToJob'
  | 'isProcessInJob'
  | 'terminateProcessJob'
  | 'releaseProcessJob'
  | 'closeProcessJob'
  | 'listProcessJobPids'
  | 'getProcessAffinityMask'
  | 'setProcessAffinityMask'
>

function loadNativeJobApi(platform: NodeJS.Platform = process.platform): NativeJobApi | null {
  if (platform !== 'win32') {
    return null
  }
  try {
    const security = loadedWindowsSecurity()
    if (
      !security ||
      !security.addon.hasNativeExport('createProcessJob') ||
      !security.addon.hasNativeExport('assignProcessToJob') ||
      !security.addon.hasNativeExport('terminateProcessJob') ||
      !security.addon.hasNativeExport('releaseProcessJob') ||
      !security.addon.hasNativeExport('closeProcessJob') ||
      !security.addon.hasNativeExport('isProcessInJob') ||
      !security.addon.hasNativeExport('listProcessJobPids') ||
      !security.addon.hasNativeExport('getProcessAffinityMask') ||
      !security.addon.hasNativeExport('setProcessAffinityMask')
    ) {
      return null
    }
    return security.addon
  } catch {
    return null
  }
}

export function isWindowsProcessJobAvailable(
  platform: NodeJS.Platform = process.platform
): boolean {
  return loadNativeJobApi(platform) !== null
}

/**
 * First-party Windows Job Object wrapper backed by `@orca/windows-security`.
 * Supports KILL_ON_JOB_CLOSE, strict no-breakaway default, nested jobs (Win8+), and CCD affinity.
 */
export class WindowsProcessJob {
  private closed = false
  private releasePending = false
  private jobTerminated = false
  private terminateSucceeded = false
  private rootAssigned = false
  private affinityEffective: boolean

  private constructor(
    private readonly api: NativeJobApi,
    private readonly nativeJob: NativeWindowsProcessJob,
    private readonly requestedAffinityMask: string | null,
    private readonly log?: (event: string, details?: Record<string, unknown>) => void
  ) {
    this.affinityEffective = nativeJob.affinityApplied
  }

  static create(
    options: WindowsProcessJobCreateOptions = {},
    platform: NodeJS.Platform = process.platform
  ): WindowsProcessJob | null {
    const api = loadNativeJobApi(platform)
    if (!api) {
      return null
    }
    const affinityMask = options.affinityMask ?? null
    try {
      const nativeJob = api.createProcessJob({
        killOnClose: options.killOnClose ?? true,
        allowBreakaway: options.allowBreakaway ?? false,
        ...(affinityMask ? { affinityMask } : {}),
        ...(options.activeProcessLimit ? { activeProcessLimit: options.activeProcessLimit } : {})
      })
      return new WindowsProcessJob(api, nativeJob, affinityMask, options.log ?? console.debug)
    } catch (error) {
      options.log?.('windows-job-create-failed', {
        error: error instanceof Error ? error.message : String(error)
      })
      return null
    }
  }

  get assigned(): boolean {
    return this.rootAssigned
  }

  get affinityApplied(): boolean {
    return this.affinityEffective
  }

  get terminated(): boolean {
    return this.jobTerminated
  }

  assign(pid: number): WindowsJobAssignResult {
    if (this.closed || !Number.isSafeInteger(pid) || pid <= 0) {
      return {
        assigned: false,
        affinityApplied: false,
        affinityScope: 'none',
        effectiveMask: null,
        errorCode: null,
        affinityErrorCode: null
      }
    }
    try {
      const result = this.api.assignProcessToJob(
        this.nativeJob,
        pid,
        this.requestedAffinityMask ? { affinityMask: this.requestedAffinityMask } : undefined
      )
      if (result.assigned) {
        this.rootAssigned = true
      } else {
        this.log?.('windows-job-assign-failed', {
          pid,
          errorCode: result.errorCode
        })
      }
      this.affinityEffective = result.affinityApplied
      if (this.requestedAffinityMask) {
        this.log?.('windows-affinity-assigned', {
          pid,
          requestedMask: this.requestedAffinityMask,
          scope: result.affinityScope,
          effectiveMask: result.effectiveMask,
          errorCode: result.affinityErrorCode
        })
      }
      return result
    } catch (error) {
      this.log?.('windows-job-assign-failed', {
        pid,
        error: error instanceof Error ? error.message : String(error)
      })
      return {
        assigned: false,
        affinityApplied: false,
        affinityScope: 'none',
        effectiveMask: null,
        errorCode: null,
        affinityErrorCode: null
      }
    }
  }

  holds(pid: number): boolean | null {
    if (this.closed || !Number.isSafeInteger(pid) || pid <= 0) {
      return null
    }
    try {
      return this.api.isProcessInJob(this.nativeJob, pid)
    } catch {
      return null
    }
  }

  listPids(): number[] | null {
    if (this.closed) {
      return null
    }
    try {
      return this.api.listProcessJobPids(this.nativeJob)
    } catch {
      return null
    }
  }

  terminate(exitCode = 1): boolean {
    if (this.closed || this.releasePending) {
      return this.terminateSucceeded
    }
    this.closed = true
    this.jobTerminated = true
    try {
      this.terminateSucceeded = this.api.terminateProcessJob(this.nativeJob, exitCode)
    } catch {
      this.terminateSucceeded = false
    }
    return this.terminateSucceeded
  }

  release(): boolean {
    if (this.closed) {
      return true
    }
    try {
      this.closed = this.api.releaseProcessJob(this.nativeJob)
    } catch {
      this.closed = false
    }
    this.releasePending = !this.closed
    if (this.releasePending) {
      this.log?.('windows-job-release-failed')
    }
    return this.closed
  }

  /** Closes the job handle directly; with KILL_ON_JOB_CLOSE enabled, the kernel terminates all members. */
  close(): boolean {
    if (this.releasePending) {
      return false
    }
    if (this.closed) {
      return true
    }
    this.closed = true
    try {
      return this.api.closeProcessJob(this.nativeJob)
    } catch {
      return false
    }
  }
}

export function applyWindowsProcessAffinityMask(
  pid: number,
  mask: string | null | undefined,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (platform !== 'win32' || !mask || !Number.isSafeInteger(pid) || pid <= 0) {
    return false
  }
  const api = loadNativeJobApi(platform)
  if (!api) {
    return false
  }
  try {
    if (!api.setProcessAffinityMask(pid, mask).ok) {
      return false
    }
    const effective = api.getProcessAffinityMask(pid)
    return effective !== null && BigInt(effective.processMask) === BigInt(mask)
  } catch {
    return false
  }
}

export function readWindowsProcessAffinityMask(
  pid?: number,
  platform: NodeJS.Platform = process.platform
): WindowsProcessAffinityMask | null {
  const api = loadNativeJobApi(platform)
  if (!api) {
    return null
  }
  try {
    return api.getProcessAffinityMask(pid)
  } catch {
    return null
  }
}

/** Attaches a KILL_ON_JOB_CLOSE + affinity job to a direct child process and releases it on natural exit. */
export function attachWindowsProcessJobToChild(
  child: { pid?: number; once: (event: 'close', listener: () => void) => unknown },
  options?: { affinityMask?: string | null; allowBreakaway?: boolean }
): WindowsProcessJob | null {
  if (process.platform !== 'win32' || child.pid === undefined || child.pid <= 0) {
    return null
  }
  const job = WindowsProcessJob.create({
    killOnClose: true,
    allowBreakaway: options?.allowBreakaway ?? false,
    affinityMask: options?.affinityMask ?? null
  })
  if (!job) {
    return null
  }
  if (!job.assign(child.pid).assigned) {
    job.close()
    return null
  }
  child.once('close', () => {
    releaseWindowsIsolation(job)
  })
  return job
}
