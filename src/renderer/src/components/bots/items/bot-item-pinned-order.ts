import { botRefKey, type BotRef } from '@/lib/bot-hosts'

const defaultOrder = ['chat', 'original', 'page'] as const
export type PinnedChip = (typeof defaultOrder)[number]

export function pinnedOrderKey(bot: BotRef): string {
  return `orca.bots.itemPinnedOrder:${botRefKey(bot)}`
}

export function parsePinnedOrder(raw: string | null): PinnedChip[] {
  try {
    const saved: unknown = JSON.parse(raw ?? 'null')
    if (Array.isArray(saved)) {
      const known = saved.filter((id): id is PinnedChip => defaultOrder.some((key) => key === id))
      return [...new Set([...known, ...defaultOrder])]
    }
  } catch {
    // A damaged preference must not hide any chip.
  }
  return [...defaultOrder]
}

export function readPinnedOrder(bot: BotRef): PinnedChip[] {
  try {
    return parsePinnedOrder(localStorage.getItem(pinnedOrderKey(bot)))
  } catch {
    return [...defaultOrder]
  }
}

export function movePinnedChip(
  order: readonly PinnedChip[],
  from: PinnedChip,
  to: PinnedChip
): PinnedChip[] {
  const next = order.filter((id) => id !== from)
  next.splice(order.indexOf(to), 0, from)
  return next
}

export function savePinnedOrder(bot: BotRef, order: readonly PinnedChip[]): void {
  try {
    localStorage.setItem(pinnedOrderKey(bot), JSON.stringify(order))
  } catch {
    // Keep the new order in memory even when storage is full.
  }
}
