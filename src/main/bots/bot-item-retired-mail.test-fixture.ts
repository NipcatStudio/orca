// Persist an unacknowledged historical batch and retire its second member before the reader starts.
import { BOT_ITEM_MAIL_SENDER } from '#shared/bots/items/bot-item-mail-sender'
import { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import { BotItemsStore } from './items/bot-items-store'

const [, , itemsFile, inboxFile, chatId] = process.argv
if (!itemsFile || !inboxFile || !chatId) {
  throw new Error('Expected two temporary databases and a chat')
}
const items = BotItemsStore.open(itemsFile)
const db = new OrchestrationDb(inboxFile)
const owner = { kind: 'owner' } as const
try {
  const uids = ['a', 'b', 'c']
  for (const uid of uids) {
    items.add(
      {
        uid,
        title: uid,
        ownerBotId: 'bot-1',
        chatId,
        laneId: uid === 'c' ? 'home' : 'lane-1',
        status: 'planned',
        links: [],
        source: { kind: 'chat', title: 'Original' }
      },
      { kind: 'bot', botId: 'bot-1', chatId }
    )
  }
  items.ownerStatus({ uids, to: 'planned', comment: 'Continue' }, owner)
  db.messages.insertMessage({
    id: 'msg_item_e4',
    from: BOT_ITEM_MAIL_SENDER,
    to: `orca_session_id:${chatId}`,
    subject: 'Continue',
    orcaAuthored: 'item-mail',
    payload: JSON.stringify({
      botItems: [
        { uid: 'a', eventId: 'e4', kind: 'commented' },
        { uid: 'b', eventId: 'e5', kind: 'commented' }
      ]
    })
  })
  items.reassign('b', { kind: 'bot', botId: 'bot-2', name: 'Other' }, owner, { expectedVersion: 2 })
  items.forgetBot('bot-2')
} finally {
  db.close()
  items.dispose()
}
