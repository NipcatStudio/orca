import type { ChildProcess } from 'node:child_process'
import type { ProcessSpec } from './process-spec'

export type WindowsProcessIsolationHandle = {
  /** True when the child was assigned to a Windows Job Object. */
  readonly assigned: boolean
  /** True when CPU affinity was applied to the job or process. */
  readonly affinityApplied: boolean
  /** Terminates the entire job tree (including orphans) and closes the job handle. */
  terminate(): boolean
  /** Closes the job handle; with KILL_ON_JOB_CLOSE, any surviving orphans are reaped by the kernel. */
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
  const handle = isolateWindowsChildProcess(child, spec)
  if (!handle?.assigned) {
    handle?.close()
    return undefined
  }
  return {
    stop: async () => {
      const ok = handle.terminate()
      if (ok) {
        onTerminated()
      }
      return ok
    },
    close: () => handle.close()
  }
}
