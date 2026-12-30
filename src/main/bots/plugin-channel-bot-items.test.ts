import { expect, it } from 'vitest'
import { pluginChannelBotItems } from '../plugins/local-channels/plugin-channel-bot-items'
import { OLD, routingFixture } from './bot-lane-routing.test-fixture'

it('does not treat a plugin answer recorded with an owner actor as a local decision', async () => {
  const { runtime, bot, remote, items, add } = routingFixture()
  Object.assign(runtime.parts.bots.botItems, { sendOwedMail: async () => {} })
  const bridge = pluginChannelBotItems({
    runtime,
    requirePlugin: () => {},
    botRunsPlugin: (_, id) => id === bot.id,
    itemRunsPlugin: (_, item) => item.ownerBotId === bot.id,
    items: () => remote,
    lanes: () => []
  })
  const itemUid = add('working')
  const botId = bot.id
  const pluginKey = 'fixture.channel'
  const ask = () =>
    items.set(
      itemUid,
      {
        status: 'needs_you',
        ask: { questions: [{ prompt: 'Color?', options: [{ label: 'Amber' }, { label: 'Blue' }] }] }
      },
      { kind: 'bot', botId, chatId: OLD }
    )
  ask()
  await bridge.commentItem({ pluginKey, itemUid, botId, text: 'Blue' })
  const reply = items.events(itemUid, 0, 20).find((event) => event.data.answers)
  expect(reply).toMatchObject({
    actor: { kind: 'owner' },
    data: { via: { kind: 'plugin-channel', pluginKey } }
  })
  expect(items.ownerAnswersSince(botId, 0, 20)).toEqual([])
  ask()
  items.ownerComment(itemUid, 'Amber', { kind: 'owner' })
  expect(items.ownerAnswersSince(botId, 0, 20)).toMatchObject([
    { pairs: [{ question: 'Color?', answer: 'Amber' }] }
  ])
})
