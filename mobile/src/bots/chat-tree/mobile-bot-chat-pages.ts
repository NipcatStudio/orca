// Keeps shown and paged finished workers across refreshes, dropping any running again.
import type { BotChatTreeWorker } from '../../../../src/shared/bots/chat-tree/bot-chat-tree'
import { mergeShownFinished } from '../../../../src/shared/bots/chat-tree/bot-chat-tree-model'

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
