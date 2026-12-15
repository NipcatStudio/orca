const defaultOrder = ['chat', 'original', 'page'] as const
const storageKey = 'orca.bots.itemPinnedOrder'
export type PinnedChip = (typeof defaultOrder)[number]

export function readPinnedOrder(): PinnedChip[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? 'null')
    if (Array.isArray(saved)) {
      const known = saved.filter((id): id is PinnedChip => defaultOrder.some((key) => key === id))
      return [...new Set([...known, ...defaultOrder])]
    }
  } catch {
    // Storage may be unavailable or corrupt.
  }
  return [...defaultOrder]
}

export function movePinnedChip(
  order: PinnedChip[],
  from: PinnedChip,
  to: PinnedChip
): PinnedChip[] {
  const next = order.filter((id) => id !== from)
  next.splice(order.indexOf(to), 0, from)
  try {
    localStorage.setItem(storageKey, JSON.stringify(next))
  } catch {
    // Keep the new order in memory even when storage is full.
  }
  return next
}
