import { recordUpdaterLifecycle } from '../updater-lifecycle-diagnostics'
import {
  PRE_QUIT_CLEANUP_TIMEOUT_MS,
  REQUIRED_PRE_QUIT_CLEANUP_TIMEOUT_MS,
  type PreQuitCleanupFailureMode
} from './updater-state'

export async function runBeforeUpdateQuitCleanup(args: {
  onBeforeQuitCleanup: (() => void | Promise<void>) | null
  onBeforeQuitFailure: PreQuitCleanupFailureMode
}): Promise<void> {
  const { onBeforeQuitCleanup, onBeforeQuitFailure } = args
  if (!onBeforeQuitCleanup) {
    return
  }

  const timeoutMs =
    onBeforeQuitFailure === 'abort'
      ? REQUIRED_PRE_QUIT_CLEANUP_TIMEOUT_MS
      : PRE_QUIT_CLEANUP_TIMEOUT_MS
  let timeout: ReturnType<typeof setTimeout> | null = null
  const cleanup = Promise.resolve()
    .then(() => onBeforeQuitCleanup?.())
    .catch((error) => {
      recordUpdaterLifecycle(
        'pre_quit_cleanup_failed',
        { errorType: error instanceof Error ? error.name : typeof error },
        {
          level: 'warn',
          message:
            onBeforeQuitFailure === 'abort'
              ? 'Pre-quit cleanup failed; aborting update install'
              : 'Pre-quit cleanup failed; continuing update install'
        }
      )
      if (onBeforeQuitFailure === 'abort') {
        throw error
      }
    })
  const timeoutResult = new Promise<'timeout'>((resolve) => {
    timeout = setTimeout(() => resolve('timeout'), timeoutMs)
  })

  try {
    const result = await Promise.race([cleanup.then(() => 'done' as const), timeoutResult])
    if (result === 'timeout') {
      recordUpdaterLifecycle(
        'pre_quit_cleanup_timeout',
        { timeoutMs },
        {
          level: 'warn',
          message:
            onBeforeQuitFailure === 'abort'
              ? `Pre-quit cleanup exceeded ${timeoutMs}ms; aborting update install`
              : `Pre-quit cleanup exceeded ${timeoutMs}ms; continuing update install`
        }
      )
      if (onBeforeQuitFailure === 'abort') {
        throw new Error(`Pre-quit cleanup exceeded ${timeoutMs}ms before update install`)
      }
    }
  } finally {
    if (timeout) {
      clearTimeout(timeout)
    }
  }
}
