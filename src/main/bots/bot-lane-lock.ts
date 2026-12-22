import { botHomeKey, type BotHomeOf } from '../../shared/bots/bot-home-of'
import { runKeyedSerializedOperation } from '../../shared/concurrency/keyed-serialized-operations'

export const botChatQueues = new Map<string, Promise<void>>()
export const botLaneLockKey = (botId: string, homeOf: BotHomeOf, slug: string): string =>
  JSON.stringify([botId, botHomeKey(homeOf), slug])

export function withBotLaneLock<T>(
  botId: string,
  homeOf: BotHomeOf,
  slug: string,
  work: () => Promise<T>
): Promise<T> {
  return runKeyedSerializedOperation(botChatQueues, botLaneLockKey(botId, homeOf, slug), work)
}
