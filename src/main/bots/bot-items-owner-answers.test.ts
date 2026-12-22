import { expect, it } from 'vitest'
import SyncDatabase from '../sqlite/sync-database'
import { ensureKeptWaitingAsks } from './items/bot-item-waiting-ask-keep'
import { migrateBotItems } from './items/bot-items-schema'
import { BotItemsStore } from './items/bot-items-store'
import { ownerAnswersFromRows } from './bot-items-owner-answers'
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
      { title: 'Daily routine', at: 120, pairs: [{ question: 'Which color?', answer: 'Amber' }] }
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
      {
        title: 'Daily routine',
        at: 140,
        pairs: [{ question: 'Which color?', answer: 'Use green instead' }]
      }
    ])
    expect(store.ownerAnswersSince(bot.botId, 120, 20, 139)).toEqual(result)
    for (const via of [
      { kind: 'plugin-channel', pluginKey: 'fixture' },
      { kind: 'slack' }
    ] as const) {
      ask()
      store.ownerComment(
        uid,
        'Blue',
        { kind: 'owner' },
        [],
        150,
        undefined,
        undefined,
        false,
        [],
        [],
        undefined,
        via
      )
    }
    expect(store.ownerAnswersSince(bot.botId, 141, 20)).toEqual([])
    db.exec(
      `UPDATE item_events SET data = json_remove(data, '$.via', '$.ownerSourced') WHERE kind = 'commented'`
    )
    expect(store.ownerAnswersSince(bot.botId, 0, 20)).toEqual([])
  } finally {
    store.dispose()
  }
})

it('keeps each decision, selected details and extra words together in one chat per answer', () => {
  const question = {
    ask: {
      questions: [
        {
          prompt: 'Color?',
          options: [
            { label: 'Amber', detail: 'Use warm highlights' },
            { label: 'Blue', detail: 'Unused choice' }
          ]
        },
        { prompt: 'Size?', options: [{ label: 'Large' }, { label: 'Small' }] }
      ]
    }
  }
  const read = (text: string) =>
    withOwnerAnswers(
      [],
      ownerAnswersFromRows([{ title: 'Theme', at: 120, question, reply: { text } }], 1),
      100
    )
  const picked = read('Color? → Amber\nSize? → Small\nAlways keep the border')
  expect(picked).toHaveLength(1)
  const shown = chatsText(picked)
  expect(shown).toContain('Color?\nOwner answer: Amber: Use warm highlights')
  expect(shown).not.toContain('Unused choice')
  expect(shown).toContain('Size?\nOwner answer: Small')
  expect(shown).toContain('Owner answer: Always keep the border')
  expect(chatsText(read('Use the default theme'))).toContain(
    'Color? Size?\nOwner answer: Use the default theme'
  )
})
