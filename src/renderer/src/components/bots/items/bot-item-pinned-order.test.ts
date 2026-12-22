// @vitest-environment happy-dom
import { afterEach, expect, it } from 'vitest'
import {
  movePinnedChip,
  parsePinnedOrder,
  readPinnedOrder,
  savePinnedOrder
} from './bot-item-pinned-order'

const bot = { hostId: 'local', id: 'reviewer' } as const

afterEach(() => localStorage.clear())

it('keeps the saved order separate for each bot and host, ignoring the old shared preference', () => {
  localStorage.setItem('orca.bots.itemPinnedOrder', '["original","page","chat"]')
  const other = { ...bot, id: 'second' }
  const remote = { ...bot, hostId: 'runtime:env-1' } as const
  const order = readPinnedOrder(bot)
  expect(order).toEqual(['chat', 'original', 'page'])
  savePinnedOrder(bot, movePinnedChip(order, 'page', 'chat'))
  expect(readPinnedOrder(other)).toEqual(['chat', 'original', 'page'])
  expect(readPinnedOrder(remote)).toEqual(['chat', 'original', 'page'])
  savePinnedOrder(remote, movePinnedChip(order, 'chat', 'page'))
  expect(readPinnedOrder(bot)).toEqual(['page', 'chat', 'original'])
  expect(readPinnedOrder(remote)).toEqual(['original', 'page', 'chat'])
})

it('preserves the first position of known kinds and appends any newly available kinds', () => {
  expect(parsePinnedOrder('["page",null,"future","chat","page"]')).toEqual([
    'page',
    'chat',
    'original'
  ])
  expect(parsePinnedOrder('["original"]')).toEqual(['original', 'chat', 'page'])
  expect(parsePinnedOrder('{')).toEqual(['chat', 'original', 'page'])
  expect(parsePinnedOrder('{}')).toEqual(['chat', 'original', 'page'])
})
