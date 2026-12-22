import { expect, it } from 'vitest'
import { BotPanelHistory, type PanelEntry } from './bot-panel-history'
import { createBotSettingsLeaveGuards } from './settings-view/bot-settings-leave-guard'

const home: PanelEntry = { tab: 'bot-activity' }
const item: PanelEntry = { tab: 'bot-activity', itemUid: '11' }
const settings: PanelEntry = { tab: 'bot-activity', settings: { botKey: 'a', page: null } }
const connectors: PanelEntry = { tab: 'bot-connectors', rowKey: null }
const detail: PanelEntry = { tab: 'bot-connectors', rowKey: 'row' }
const chats: PanelEntry = { tab: 'bot-chats' }
const memory: PanelEntry = { tab: 'bot-activity', settings: { page: 'memory', botKey: 'a' } }
const places: PanelEntry[] = [
  home,
  item,
  { tab: 'bot-activity', itemUid: '12' },
  chats,
  { tab: 'bot-people' },
  connectors,
  detail,
  { tab: 'explorer', root: undefined },
  { tab: 'explorer', root: 'src' },
  settings,
  memory,
  { tab: 'bot-activity', settings: { page: 'memory', memoryTab: 'history', botKey: 'a' } }
]

it('round trips each panel destination once, ignoring replay and duplicate observations', async () => {
  const history = new BotPanelHistory()
  const shown: PanelEntry[] = []
  history.attach({
    key: 'a',
    show: (entry) => {
      shown.push(entry)
      history.visit('a', home)
    }
  })
  for (const entry of places) {
    history.visit('a', entry)
    history.visit('a', { ...entry })
  }
  for (const entry of places.slice(0, -1).toReversed()) {
    expect(await history.navigate('back')).toBe(true)
    history.visit('a', entry)
    expect(history.current('a')).toEqual(entry)
  }
  expect(await history.navigate('back')).toBe(false)
  expect(shown).toEqual(places.slice(0, -1).toReversed())
  for (const entry of places.slice(1)) {
    expect(await history.navigate('forward')).toBe(true)
    expect(history.current('a')).toEqual(entry)
  }
  expect(await history.navigate('forward')).toBe(false)
})

it('keeps a cursor for each host and group through detach, and drops only the new branch', async () => {
  const history = new BotPanelHistory()
  const attach = (key: string) => history.attach({ key, show: () => {} })
  for (const key of ['local:a', 'remote:a', 'group:a']) {
    const leave = attach(key)
    history.visit(key, home)
    history.visit(key, { tab: 'bot-activity', itemUid: key })
    await history.navigate('back')
    leave()
    expect(await history.navigate('forward')).toBe(false)
  }
  attach('local:a')
  history.visit('local:a', chats)
  expect(await history.navigate('forward')).toBe(false)
  for (const key of ['group:a', 'remote:a']) {
    attach(key)
    await history.navigate('forward')
    expect(history.current(key)).toEqual({ tab: 'bot-activity', itemUid: key })
  }
})

it('evicts the oldest visit at 50 without changing the current item', async () => {
  const history = new BotPanelHistory()
  history.attach({ key: 'a', show: () => {} })
  for (let i = 0; i < 52; i++) {
    history.visit('a', { tab: 'bot-activity', itemUid: String(i) })
  }
  for (let i = 0; i < 49; i++) {
    await history.navigate('back')
  }
  expect(history.current('a')).toEqual({ tab: 'bot-activity', itemUid: '2' })
  expect(await history.navigate('back')).toBe(false)
})

it('steps back for Home, Escape and breadcrumbs only when the parent immediately precedes the child', async () => {
  for (const [parent, child] of [
    [home, item],
    [home, settings],
    [settings, memory],
    [connectors, detail]
  ] as const) {
    const h = new BotPanelHistory()
    h.attach({ key: 'a', show: () => {} })
    for (const place of [parent, child, parent]) {
      h.visit('a', place)
    }
    expect(h.availability()).toEqual({ back: false, forward: true })
    await h.navigate('forward')
    expect(h.current('a')).toEqual(child)
    for (const place of [chats, child, parent]) {
      h.visit('a', place)
    }
    expect(h.availability()).toEqual({ back: true, forward: false })
    await h.navigate('back')
    expect(h.current('a')).toEqual(child)
  }
})

it('a refused, concurrent or superseded guard cannot move either cursor', async () => {
  const h = new BotPanelHistory()
  const guards = createBotSettingsLeaveGuards()
  h.attach({ key: 'a', show: () => {} })
  h.registerGuards(guards)
  for (const entry of [home, memory, chats]) {
    h.visit('a', entry)
  }
  await h.navigate('back')
  guards.register(async () => false)
  expect(await h.navigate('back')).toBe(false)
  expect(await h.navigate('forward')).toBe(false)
  expect(h.current('a')).toEqual(memory)
  const answer = Promise.withResolvers<boolean>()
  guards.register(() => answer.promise)
  const pending = h.navigate('back')
  expect(await h.navigate('forward')).toBe(false)
  h.attach({ key: 'b', show: () => {} })
  answer.resolve(true)
  expect(await pending).toBe(false)
  expect(h.current('a')).toEqual(memory)
})

it('a deleted replay destination collapses adjacent duplicate lists without losing forward', async () => {
  for (const [parent, child] of [
    [home, item],
    [connectors, detail]
  ] as const) {
    const h = new BotPanelHistory()
    h.attach({ key: 'a', show: () => {} })
    for (const place of [parent, child, chats]) {
      h.visit('a', place)
    }
    await h.navigate('back')
    h.missing('a', child, parent)
    expect(h.current('a')).toEqual(parent)
    expect(h.availability()).toEqual({ back: false, forward: true })
    await h.navigate('forward')
    expect(h.current('a')).toEqual(chats)
  }
})
