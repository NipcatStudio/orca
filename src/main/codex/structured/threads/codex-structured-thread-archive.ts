import { setTimeout as delay } from 'node:timers/promises'
import { withTimeout } from '../../../../shared/concurrency/promise-timeout-fallback'
import { waitForCodexThreadClosings } from '../../app-server/codex-thread-closings'
import type { CodexAppServerConnection } from '../../app-server/codex-app-server-connection-types'
import {
  isCodexAppServerRequestError,
  isCodexAppServerUnsupportedError
} from '../../app-server/codex-app-server-request-error'

type ArchiveConnection = Pick<CodexAppServerConnection, 'request'>

export async function archiveCodexThread(
  connection: ArchiveConnection,
  threadId: string,
  timeoutMs: number
): Promise<boolean | 'active-writer'> {
  try {
    await connection.request('thread/archive', { threadId }, { timeoutMs })
    return true
  } catch (error) {
    if (isCodexAppServerUnsupportedError(error)) {
      return false
    }
    if (isCodexAppServerRequestError(error) && error.method === 'thread/archive') {
      if (error.message.endsWith(`thread ${threadId} already has an active writer`)) {
        return 'active-writer'
      }
      if (
        error.code === -32600 &&
        (error.message.endsWith(`no rollout found for thread id ${threadId}`) ||
          /\b(?:session|thread) (\S+) is (?:already )?archived\b/i.exec(error.message)?.[1] ===
            threadId)
      ) {
        return true
      }
    }
    console.debug('[codex] Could not archive an automation thread')
    return false
  }
}

export async function archiveReleasedCodexThread(
  connection: ArchiveConnection,
  threadId: string,
  shared: boolean
): Promise<void> {
  const attempt = () => archiveCodexThread(connection, threadId, 350)
  if ((await attempt()) === 'active-writer') {
    // Waiting for the lease itself here would deadlock its release.
    await (shared ? withTimeout(waitForCodexThreadClosings(threadId), 250, undefined) : delay(75))
    if ((await attempt()) === 'active-writer') {
      console.debug('[codex] Automation thread still has a writer after unsubscribe')
    }
  }
}
