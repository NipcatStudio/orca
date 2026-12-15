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
  enabled: boolean,
  pid: number | undefined,
  affinityMask: string | null
): DirectWindowsProviderJobController | null {
  if (platform !== 'win32' || !enabled || pid === undefined) {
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
        job.release()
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
