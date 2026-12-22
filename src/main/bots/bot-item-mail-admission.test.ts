import { expect, it } from 'vitest'
import { BotItemsStore } from './items/bot-items-store'
import { BotItemWriteRevisions } from './items/bot-item-write-revisions'
import { botItemMailAdmission } from './bot-item-mail-admission'
import { memoryBotItemsRemote } from '../runtime/rpc/methods/orchestration/messaging/bot-recipient.test-fixture'

it('rejects a pending unassigned-chat reply when its item moves to a lane during admission', async () => {
  const store = BotItemsStore.open(':memory:')
  const itemWrites = new BotItemWriteRevisions()
  const actor = { kind: 'bot', botId: 'bot', chatId: 'chat' } as const
  try {
    const { uid } = store.add(
      {
        ownerBotId: 'bot',
        chatId: 'chat',
        source: { kind: 'chat', title: null },
        title: 'Work',
        status: 'working',
        links: []
      },
      actor
    )
    store.ownerComment(uid, 'Continue', { kind: 'owner' })
    const owed = store.owedMail(0).mails[0]!
    const host = { itemWrites, openedStore: () => memoryBotItemsRemote(store) }
    const admitted = await botItemMailAdmission(host, owed)
    expect(admitted()).toBe(true)
    itemWrites.sent('set', [uid, { laneId: 'lane' }])
    store.set(uid, { laneId: 'lane' }, actor)
    expect(admitted()).toBe(false)
    expect((await botItemMailAdmission(host, owed))()).toBe(false)
    const refreshed = store.owedMail(0).mails[0]!
    expect((await botItemMailAdmission(host, refreshed))()).toBe(true)
  } finally {
    store.dispose()
  }
})
