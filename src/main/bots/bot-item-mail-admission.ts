import type { BotItemMail } from './items/bot-items-schema'
import type { BotItemsHost } from './items/bot-items-runtime'

export async function botItemMailAdmission(
  host: Pick<BotItemsHost, 'itemWrites' | 'openedStore'>,
  owed: BotItemMail,
  requireVersion = false
): Promise<() => boolean> {
  const revision = host.itemWrites.itemsRevision(owed.changes.map(({ item }) => item.uid))
  const store = host.openedStore()
  if (!store) {
    return () => false
  }
  const current = await Promise.all(owed.changes.map(({ item }) => store.get(item.uid)))
  const matches = current.every((item, index) => {
    const expected = owed.changes[index]!.item
    return (
      item !== null &&
      (!requireVersion ||
        (item.version === expected.version && item.lastEventId === expected.lastEventId)) &&
      item.ownerBotId === expected.ownerBotId &&
      item.chatId === expected.chatId &&
      item.laneId === expected.laneId &&
      JSON.stringify(item.actsForAccounts) === JSON.stringify(expected.actsForAccounts)
    )
  })
  return () => matches && host.itemWrites.itemsUnchanged(revision)
}
