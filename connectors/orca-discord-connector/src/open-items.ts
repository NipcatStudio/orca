import { Problem, type Host } from './config.ts'

export async function* openItems(host: Host, botId: string) {
  let cursor: { at: number; number: number } | undefined
  for (;;) {
    const { items } = await host.call('channel.botItems.list', {
      botId,
      openOnly: true,
      limit: 50,
      cursor
    })
    const last = items.at(-1)
    if (last && last.number === cursor?.number && last.lastActivityAt === cursor.at) {
      throw new Problem('Item cursor did not advance.')
    }
    yield* items
    if (!last || items.length < 50) {
      return
    }
    cursor = { at: last.lastActivityAt, number: last.number }
  }
}
