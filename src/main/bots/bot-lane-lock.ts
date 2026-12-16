import { botHomeKey, type BotHomeOf } from '../../shared/bots/bot-home-of'
import { runKeyedSerializedOperation } from '../../shared/concurrency/keyed-serialized-operations'

export const botChatQueues = new Map<string, Promise<void>>()
export const botLaneLockKey = (botId: string, homeOf: BotHomeOf, slug: string): string =>
  JSON.stringify([botId, botHomeKey(homeOf), slug])

const pendingReplacementsByRuntime = new WeakMap<object, Map<string, number>>()

export function beginPendingBotLaneReplacement(runtime: object, laneId: string): () => void {
  let counts = pendingReplacementsByRuntime.get(runtime)
  if (!counts) {
    counts = new Map()
    pendingReplacementsByRuntime.set(runtime, counts)
  }
  counts.set(laneId, (counts.get(laneId) ?? 0) + 1)
  let finished = false
  return () => {
    if (finished) {
      return
    }
    finished = true
    const current = counts.get(laneId) ?? 0
    if (current <= 1) {
      counts.delete(laneId)
    } else {
      counts.set(laneId, current - 1)
    }
  }
}

export function isBotLaneReplacementPending(runtime: object, laneId: string): boolean {
  return (pendingReplacementsByRuntime.get(runtime)?.get(laneId) ?? 0) > 0
}

export function withBotLaneLock<T>(
  botId: string,
  homeOf: BotHomeOf,
  slug: string,
  work: () => Promise<T>
): Promise<T> {
  return runKeyedSerializedOperation(botChatQueues, botLaneLockKey(botId, homeOf, slug), work)
}
