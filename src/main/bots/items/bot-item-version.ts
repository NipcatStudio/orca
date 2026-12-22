import type { BotItemExternalSync } from '#shared/bots/items/bot-items'
import { BotItemError } from './bot-item-error'
import type { BotItemRecord } from './bot-items-schema'

export function assertBotItemVersion(
  item: BotItemRecord,
  expectedVersion: number | undefined
): void {
  if (expectedVersion !== undefined && item.version !== expectedVersion) {
    throw new BotItemError(
      'item_changed',
      `Item ${item.number} changed since you looked. Read it with \`orca bot item show ${item.number}\` and decide whether your update still applies.`
    )
  }
}

export function storedExternalSync(value: BotItemExternalSync = 'inherit') {
  if (value === 'inherit') {
    return null
  }
  if (value === 'on' || value === 'off') {
    return value
  }
  throw new BotItemError('invalid_argument', 'Expected inherit, on or off.')
}
