import type { ChildProcess } from 'node:child_process'
import { terminateChild } from './spawn-process'
import { forceTerminateProcessTree } from './process-tree-termination'
import type { ProcessSpec } from './process-spec'

export type WindowsProcessIsolationHandle = {
  /** True when the child was assigned to a Windows Job Object. */
  readonly assigned: boolean
  /** True when CPU affinity was applied to the job or process. */
  readonly affinityApplied: boolean
  /** Terminates the entire job tree (including orphans) and closes the job handle. */
  terminate(): boolean
  /** Clears KILL_ON_JOB_CLOSE and closes the handle, preserving background daemons on normal exit. */
  release(): boolean
  /** Closes the job handle directly; with KILL_ON_JOB_CLOSE, any surviving orphans are reaped. */
  close(): void
}

/** Main/daemon installs the native isolator; process-host itself stays zero-native-dependency. */
export type WindowsProcessIsolator = (
  child: ChildProcess,
  spec: ProcessSpec
) => WindowsProcessIsolationHandle | null

let windowsProcessIsolator: WindowsProcessIsolator | null = null

export function setWindowsProcessIsolator(next: WindowsProcessIsolator | null): void {
  windowsProcessIsolator = next
}

export function getWindowsProcessIsolator(): WindowsProcessIsolator | null {
  return windowsProcessIsolator
}

export function isolateWindowsChildProcess(
  child: ChildProcess,
  spec: ProcessSpec
): WindowsProcessIsolationHandle | null {
  if (
    process.platform !== 'win32' ||
    spec.terminationBarrier ||
    !windowsProcessIsolator ||
    spec.windowsIsolation === false ||
    (spec.detached && !spec.windowsIsolation)
  ) {
    return null
  }
  try {
    return windowsProcessIsolator(child, spec)
  } catch {
    return null
  }
}

// A failed release still owns a lethal handle. Keep it reachable until the flag is cleared.
const pendingReleases = new Set<Pick<WindowsProcessIsolationHandle, 'release'>>()

export function releaseWindowsIsolation(
  handle: Pick<WindowsProcessIsolationHandle, 'release'>
): void {
  if (pendingReleases.has(handle)) {
    return
  }
  const retry = (): void => {
    try {
      if (handle.release()) {
        pendingReleases.delete(handle)
        return
      }
    } catch {
      // The native handle must survive a failed call too.
    }
    if (!pendingReleases.has(handle)) {
      pendingReleases.add(handle)
      console.warn('Windows job release failed, retaining handle for retry')
    }
    setTimeout(retry, 5000).unref()
  }
  retry()
}

export function createWindowsIsolationGroup(
  child: ChildProcess,
  spec: ProcessSpec
): { stop: () => Promise<boolean>; close: () => void } | undefined {
  // A post-spawn job cannot prove tree exit. Preserve the caller's original barrier.
  if (
    spec.terminationBarrier ||
    !windowsProcessIsolator ||
    spec.windowsIsolation === false ||
    (spec.detached && !spec.windowsIsolation)
  ) {
    return undefined
  }
  let handle: WindowsProcessIsolationHandle | null = null
  let closed = false
  let attempt: Promise<boolean> | undefined
  const bind = (): void => {
    if (closed) {
      return
    }
    handle = isolateWindowsChildProcess(child, spec)
    if (!handle?.assigned) {
      handle?.close()
      handle = null
    }
  }
  if (child.pid === undefined) {
    child.once('spawn', bind)
  } else {
    bind()
  }

  const stop = async (): Promise<boolean> => {
    try {
      if (handle?.terminate()) {
        return false
      }
    } catch {
      // Still try the original tree while its root is held.
    }
    if (!(await forceTerminateProcessTree(child).catch(() => false))) {
      terminateChild(child, 'SIGKILL')
    }
    return false
  }
  return {
    stop: () => (attempt ??= stop()),
    close: () => {
      if (closed) {
        return
      }
      closed = true
      if (!attempt && handle) {
        if (typeof spec.windowsIsolation === 'object' && spec.windowsIsolation.killOnClose) {
          handle.close()
        } else {
          releaseWindowsIsolation(handle)
        }
      }
    }
  }
}
