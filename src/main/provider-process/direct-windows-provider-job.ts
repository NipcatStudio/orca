import { spawnProcess } from '@orca/process-host'
import type { ProviderProcessSpawner } from './provider-process-spawn'
import { releaseWindowsIsolation } from '@orca/process-host/windows-process-isolator'
import { WindowsProcessJob } from '../windows/windows-process-job'

export type DirectWindowsProviderJobController = {
  onNaturalExit(): void
  onBeginClose(): void
  terminateOption(): { terminateWindowsJob: () => boolean } | Record<string, never>
  finalizeClose(): void
}

/**
 * Manages a direct local Windows provider process's KILL_ON_JOB_CLOSE job:
 * natural exit calls release() (preserving legitimate background descendants), while
 * explicit close/terminate hands exclusive ownership to terminateTree() -> job.terminate().
 */
export function attachDirectWindowsProviderJob(
  platform: NodeJS.Platform,
  spawn: ProviderProcessSpawner | undefined,
  pid: number | undefined,
  affinityMask: string | null
): DirectWindowsProviderJobController | null {
  const direct = spawn?.windowsJobOwner
    ? spawn.windowsJobOwner === 'direct'
    : !spawn || spawn === spawnProcess
  if (platform !== 'win32' || !direct || pid === undefined) {
    return null
  }
  const job = WindowsProcessJob.create(
    { killOnClose: true, allowBreakaway: false, affinityMask },
    platform
  )
  if (!job || !job.assign(pid).assigned) {
    job?.close()
    return null
  }
  let closingOrTerminating = false
  return {
    onNaturalExit: () => {
      if (!closingOrTerminating) {
        releaseWindowsIsolation(job)
      }
    },
    onBeginClose: () => {
      closingOrTerminating = true
    },
    terminateOption: () => {
      closingOrTerminating = true
      return { terminateWindowsJob: () => job.terminate() }
    },
    finalizeClose: () => {
      job.terminate()
    }
  }
}
