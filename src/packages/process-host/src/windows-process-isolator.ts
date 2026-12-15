import type { ChildProcess } from 'node:child_process'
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
    !windowsProcessIsolator ||
    spec.windowsIsolation === false ||
    (spec.detached === true && spec.windowsIsolation !== true)
  ) {
    return null
  }
  try {
    return windowsProcessIsolator(child, spec)
  } catch {
    return null
  }
}

export function createWindowsIsolationGroup(
  child: ChildProcess,
  spec: ProcessSpec,
  onTerminated: () => void
): { stop: () => Promise<boolean>; close: () => void } | undefined {
  let handle: WindowsProcessIsolationHandle | null =
    child.pid !== undefined ? isolateWindowsChildProcess(child, spec) : null
  if (child.pid !== undefined && !handle?.assigned) {
    handle?.close()
    return undefined
  }
  if (child.pid === undefined && (!windowsProcessIsolator || spec.windowsIsolation === false)) {
    return undefined
  }
  let stopped = false
  let closed = false
  let reported = false
  const reportOnce = (): void => {
    if (!reported) {
      reported = true
      onTerminated()
    }
  }
  const killOnNormalClose =
    typeof spec.windowsIsolation === 'object' && spec.windowsIsolation.killOnClose === true

  if (child.pid === undefined) {
    child.once('spawn', () => {
      if (closed) {
        return
      }
      const late = isolateWindowsChildProcess(child, spec)
      if (!late?.assigned) {
        late?.close()
        return
      }
      handle = late
      if (stopped) {
        handle.terminate()
        reportOnce()
      }
    })
  }

  return {
    stop: async () => {
      stopped = true
      const ok = handle ? handle.terminate() : false
      reportOnce()
      return ok
    },
    close: () => {
      closed = true
      if (!stopped && handle) {
        if (killOnNormalClose) {
          handle.close()
        } else if (!handle.release()) {
          handle.close()
        }
      }
      reportOnce()
    }
  }
}
