import { forceTerminateProcessTree, signalProcessTree } from './process-tree-termination'
import type { ChildProcess } from 'node:child_process'
import { createPosixGroupTermination } from './posix-group-termination'
import { createWindowsIsolationGroup } from './windows-process-isolator'
import type { LaunchedProcess, ProcessSpec } from './process-spec'

export function resolveProcessGroupTermination(
  child: ChildProcess,
  spec: ProcessSpec,
  owned: LaunchedProcess['ownedGroup'],
  onTerminated: () => void
): { stop: () => Promise<boolean>; close: () => void } | undefined {
  if (process.platform === 'win32') {
    return createWindowsIsolationGroup(child, spec)
  }
  if (owned) {
    owned.onTerminated(onTerminated)
    return owned
  }
  const wait = spec.terminationBarrier === 'wait-for-posix-group'
  return spec.terminationBarrier === true || wait
    ? createPosixGroupTermination(child, onTerminated, wait)
    : undefined
}

export async function requestBarrierTermination(
  child: ChildProcess,
  spec: ProcessSpec,
  action: 'signal' | 'force'
): Promise<boolean> {
  try {
    if (typeof spec.terminationBarrier === 'object') {
      return await spec.terminationBarrier[action](child)
    }
    return await (action === 'force' ? forceTerminateProcessTree(child) : signalProcessTree(child))
  } catch {
    return false
  }
}
