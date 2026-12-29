// Keeps shown and refreshed first-screen finished workers across refreshes, dropping any running again.
import type { BotChatTreeWorker } from '../../../../src/shared/bots/chat-tree/bot-chat-tree'
import {
  botChatTreeCursor,
  finishedRefOrder,
  mergeShownFinished
} from '../../../../src/shared/bots/workspaces/bot-workspace-chats'

export type PhoneBotChatPage = {
  workers: BotChatTreeWorker[]
  /** Page through the gap independently of the older rows still on screen. */
  gap?: { until: BotChatTreeWorker; after?: BotChatTreeWorker }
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
  const newest = previous[0]
  const gap =
    newest && !previous.some((worker) => firstKeys.has(worker.key))
      ? { until: current?.gap?.until ?? newest }
      : current?.gap
  return {
    workers: mergeShownFinished(first, previous),
    gap
  }
}

export function phoneBotChatPageAfter(
  page: PhoneBotChatPage | undefined,
  shown: readonly BotChatTreeWorker[]
): BotChatTreeWorker | undefined {
  return page?.gap ? page.gap.after : shown.at(-1)
}

export function rememberPhoneBotChatLoadedPage(
  current: PhoneBotChatPage | undefined,
  page: readonly BotChatTreeWorker[],
  requested: PhoneBotChatPage | null = current ?? null
): PhoneBotChatPage {
  const gap = current?.gap
  if (current && (page.length === 0 || gap !== requested?.gap)) {
    return current
  }
  const workers = mergeShownFinished(page, current?.workers ?? [])
  const last = page.at(-1)
  if (gap && last && finishedRefOrder(botChatTreeCursor(last), botChatTreeCursor(gap.until)) < 0) {
    return { workers, gap: { until: gap.until, after: last } }
  }
  return { workers }
}
