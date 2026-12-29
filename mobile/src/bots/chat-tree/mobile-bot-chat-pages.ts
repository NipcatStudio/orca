// Keeps shown and refreshed first-screen finished workers across refreshes, dropping any running again.
import type { BotChatTreeWorker } from '../../../../src/shared/bots/chat-tree/bot-chat-tree'
import { mergeShownFinished } from '../../../../src/shared/bots/chat-tree/bot-chat-tree-model'

export type PhoneBotChatPage = {
  workers: BotChatTreeWorker[]
  /** The next page read restarts at the newest page because a refresh broke the cached cursor. */
  resetCursor?: true
}

export function mergePhoneBotChatFinishedPages(
  shown: readonly BotChatTreeWorker[],
  loaded: readonly BotChatTreeWorker[],
  page: readonly BotChatTreeWorker[],
  runningKeys: ReadonlySet<string> = new Set()
): BotChatTreeWorker[] {
  const keep = (workers: readonly BotChatTreeWorker[]): BotChatTreeWorker[] =>
    runningKeys.size === 0 ? [...workers] : workers.filter((worker) => !runningKeys.has(worker.key))
  return mergeShownFinished(keep([...shown, ...page]), keep(loaded))
}

export function rememberPhoneBotChatFinishedScreen(
  current: PhoneBotChatPage | undefined,
  firstScreen: readonly BotChatTreeWorker[]
): PhoneBotChatPage {
  const previous = current?.workers ?? []
  if (firstScreen.length === 0) {
    return current ?? { workers: [] }
  }
  const first = [...firstScreen]
  const firstKeys = new Set(first.map((worker) => worker.key))
  const resetCursor =
    current?.resetCursor === true ||
    (previous.length > 0 && !previous.some((worker) => firstKeys.has(worker.key)))
  return {
    workers: mergeShownFinished(first, previous),
    ...(resetCursor ? { resetCursor: true as const } : {})
  }
}

export function phoneBotChatPageAfter(
  page: PhoneBotChatPage | undefined,
  shown: readonly BotChatTreeWorker[]
): BotChatTreeWorker | undefined {
  return page?.resetCursor ? undefined : shown.at(-1)
}

export function rememberPhoneBotChatLoadedPage(
  current: PhoneBotChatPage | undefined,
  shown: readonly BotChatTreeWorker[],
  page: readonly BotChatTreeWorker[]
): PhoneBotChatPage {
  return {
    workers: mergePhoneBotChatFinishedPages(shown, current?.workers ?? [], page)
  }
}
