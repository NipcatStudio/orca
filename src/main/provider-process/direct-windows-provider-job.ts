import { spawnProcess } from '@orca/process-host'
import type { ProviderProcessSpawner } from './provider-process-spawn'
import { releaseWindowsIsolation } from '@orca/process-host/windows-process-isolator'
import { WindowsProcessJob } from '../windows/windows-process-job'
import { getActiveWindowsAgentAffinityMask } from '../windows/windows-cpu-affinity'

export type DirectWindowsProviderJobController = {
  readonly releasing: boolean
  onNaturalExit(): void
  onBeginClose(): void
  terminateOption(): { terminateWindowsJob?: () => boolean }
  finalizeClose(): void
}

// Natural exit transfers the job to release retries, even if a later close supplies a tree.
export function attachDirectWindowsProviderJob(
  platform: NodeJS.Platform,
  spawn: ProviderProcessSpawner | undefined,
  pid: number | undefined,
  affinityMask: string | null = getActiveWindowsAgentAffinityMask(undefined, platform)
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
  let state: 'running' | 'closing' | 'releasing' = 'running'
  return {
    get releasing() {
      return state === 'releasing'
    },
    onNaturalExit: () => {
      if (state === 'running') {
        state = 'releasing'
        releaseWindowsIsolation(job)
      }
    },
    onBeginClose: () => {
      if (state === 'running') {
        state = 'closing'
      }
    },
    terminateOption: () => {
      if (state === 'releasing') {
        return {}
      }
      state = 'closing'
      return { terminateWindowsJob: () => job.terminate() }
    },
    finalizeClose: () => {
      if (state === 'closing') {
        job.terminate()
      }
    }
  }
}
