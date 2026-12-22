import { expect, it } from 'vitest'
import { mergeLocaleCatalog } from './merge-locale-catalog'

it('retains nested siblings, plural forms and rich interpolation without sharing mutable groups', () => {
  const base = { bots: { items: { title: 'Items' } }, settings: { title: 'Settings' } }
  const extra = { bots: { items: { count_one: 'One', count_other: '<b>{{count}}</b> items' } } }
  const merged = mergeLocaleCatalog(base, extra)
  expect(merged).toEqual({
    bots: { items: { title: 'Items', count_one: 'One', count_other: '<b>{{count}}</b> items' } },
    settings: { title: 'Settings' }
  })
  expect(merged.settings).not.toBe(base.settings)
  expect(base.bots.items).toEqual({ title: 'Items' })
  expect(extra.bots.items).toEqual({ count_one: 'One', count_other: '<b>{{count}}</b> items' })
})

it.each([
  ['same', 'same'],
  ['original', 'replacement'],
  ['original', { title: 'nested' }],
  [{ title: 'nested' }, 'replacement'],
  ['original', null],
  [{ title: 'nested' }, []]
])('rejects leaf collisions and incompatible groups at the full path', (original, replacement) => {
  expect(() =>
    mergeLocaleCatalog({ bots: { items: original } }, { bots: { items: replacement } })
  ).toThrow('Locale overlay conflict: bots.items')
})
