import { expect, it } from 'vitest'
import SyncDatabase from '../sqlite/sync-database'
import { ensureKeptWaitingAsks } from './bot-item-waiting-ask-keep'
import { migrateBotItems } from './bot-items-schema'
import { BotItemsStore } from './bot-items-store'
import { chatsText, withOwnerAnswers } from './bot-memory-tidy-up-chats'

it('pairs only verified owner answers with the linked question inside the requested window', () => {
  const db = new SyncDatabase(':memory:')
  migrateBotItems(db)
  ensureKeptWaitingAsks(db)
  const store = new BotItemsStore(db, false)
  try {
    const bot = { kind: 'bot' as const, botId: 'fixture-bot', chatId: 'chat' }
    const { uid } = store.add(
      {
        ownerBotId: bot.botId,
        chatId: bot.chatId,
        source: { kind: 'home', title: null },
        title: 'Daily routine',
        status: 'working',
        links: []
      },
      bot,
      100
    )
    const ask = () =>
      store.set(
        uid,
        {
          status: 'needs_you',
          ask: {
            questions: [
              { prompt: 'Which color?', options: [{ label: 'Amber' }, { label: 'Blue' }] }
            ]
          }
        },
        bot,
        110
      )
    ask()
    store.ownerComment(uid, 'Amber', { kind: 'owner' }, [], 120)
    expect(store.ownerAnswersSince(bot.botId, 121, 20)).toEqual([])
    const result = store.ownerAnswersSince(bot.botId, 120, 20)
    expect(result).toEqual([
      { title: 'Daily routine', at: 120, question: 'Which color?', answer: 'Amber' }
    ])
    const chats = withOwnerAnswers([], result, 120)
    expect(chatsText(chats)).toContain('Needs you: Which color?\nOwner answer: Amber')
    expect(chatsText(chats, true)).toContain('Needs you: Which color?\nOwner answer: Amber')
    ask()
    store.ownerComment(
      uid,
      'Blue',
      { kind: 'owner', person: { accountId: 'teammate', name: 'Fixture' } },
      [],
      130
    )
    expect(store.ownerAnswersSince(bot.botId, 121, 20)).toEqual([])
    expect(store.ownerAnswersSince('other-bot', 0, 20)).toEqual([])
    ask()
    store.ownerComment(uid, 'Use green instead', { kind: 'owner' }, [], 140)
    expect(store.ownerAnswersSince(bot.botId, 131, 20)).toEqual([
      { title: 'Daily routine', at: 140, question: 'Which color?', answer: 'Use green instead' }
    ])
  } finally {
    store.dispose()
  }
})
