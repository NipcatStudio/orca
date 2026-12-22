import { expect, it } from 'vitest'
import {
  recoveryThreadAnsweredDmHomeMatcher,
  threadAnsweredDmHomeKeys,
  threadAnsweredDmHomeMatcher
} from './journal-connector-reply-dm-home'

const replyRow = (
  account: string,
  deliveryId: string,
  routeKind: 'default_dm' | 'thread' | undefined,
  source: string,
  externalId: string
) => ({ account, deliveryId, routeKind, conversation: { source, externalId } })

const recoveryRow = (
  account: string,
  deliveryId: string,
  routeKind: 'default_dm' | 'thread',
  externalId: string,
  extra: {
    messageId?: string
    cut?: { turnId: string; kind: 'restart' | 'usage_limit' }
    claimMessageId?: string
  } = {}
) => ({
  ...replyRow(account, deliveryId, routeKind, 'testchan', externalId),
  messageId: extra.messageId ?? `m-${deliveryId}`,
  ...(extra.cut ? { cut: extra.cut } : {}),
  ...(extra.claimMessageId ? { claimMessageId: extra.claimMessageId } : {})
})

it('marks a DM home row answered when a same-chat thread row shares its turn', () => {
  const home = replyRow('app:bot', 'd-home', 'default_dm', 'testchan', 'app:oc_1:dm')
  const thread = replyRow('app:bot', 'd-thread', 'thread', 'testchan', 'app:oc_1:om_root')
  expect([...threadAnsweredDmHomeKeys([home, thread])]).toEqual(['app:bot\0d-home'])
  expect([...threadAnsweredDmHomeKeys([thread, home])]).toEqual(['app:bot\0d-home'])
})

it('leaves DM homes alone without a same-account, same-source, same-chat thread row', () => {
  const home = replyRow('app:bot', 'd-home', 'default_dm', 'testchan', 'app:oc_1:dm')
  expect([...threadAnsweredDmHomeKeys([home])]).toEqual([])
  expect([
    ...threadAnsweredDmHomeKeys([
      home,
      replyRow('other:bot', 'd-1', 'thread', 'testchan', 'app:oc_1:om_root'),
      replyRow('app:bot', 'd-2', 'thread', 'otherchan', 'app:oc_1:om_root'),
      replyRow('app:bot', 'd-3', 'thread', 'testchan', 'app:oc_2:om_root'),
      replyRow('app:bot', 'd-4', undefined, 'testchan', 'app:oc_1:om_root')
    ])
  ]).toEqual([])
})

it('does not treat an unclassified conversation as a DM home', () => {
  const legacy = replyRow('app:bot', 'd-home', undefined, 'slack', 'T1:D1:D1:UBOT')
  const thread = replyRow('app:bot', 'd-thread', 'thread', 'slack', 'T1:D1:D1:UBOT:1.2')
  expect([...threadAnsweredDmHomeKeys([legacy, thread])]).toEqual([])
})

it('does not match DM homes without the :dm suffix against same-app threads', () => {
  const bare = replyRow('app:bot', 'd-bare', 'default_dm', 'testchan', 'app')
  const withoutSuffix = replyRow('app:bot', 'd-chat', 'default_dm', 'testchan', 'app:oc_1')
  const threads = [
    replyRow('app:bot', 'd-1', 'thread', 'testchan', 'app:oc_1:om_root'),
    replyRow('app:bot', 'd-2', 'thread', 'testchan', 'app:oc_2:om_root')
  ]
  expect([...threadAnsweredDmHomeKeys([bare, withoutSuffix, ...threads])]).toEqual([])
})

it('keeps colons in app and chat ids when matching a :dm home', () => {
  const home = replyRow('app:bot', 'd-home', 'default_dm', 'testchan', 'cli:app:oc:chat:dm')
  const same = replyRow('app:bot', 'd-thread', 'thread', 'testchan', 'cli:app:oc:chat:om_root')
  const other = replyRow('app:bot', 'd-other', 'thread', 'testchan', 'cli:app:oc:other:om_root')
  expect([...threadAnsweredDmHomeKeys([home, same])]).toEqual(['app:bot\0d-home'])
  expect([...threadAnsweredDmHomeKeys([home, other])]).toEqual([])
})

it('pairs DM homes with threads only within the same turn', () => {
  const thread = replyRow('app:bot', 'd-thread', 'thread', 'testchan', 'app:oc_1:om_root')
  const home = replyRow('app:bot', 'd-home', 'default_dm', 'testchan', 'app:oc_1:dm')
  const turnKeyOf = (row: { deliveryId: string }) => (row.deliveryId === 'd-thread' ? 't1' : 't2')
  expect(threadAnsweredDmHomeMatcher([thread, home], turnKeyOf)(home)).toBe(false)
  expect(threadAnsweredDmHomeMatcher([thread, home], () => 't1')(home)).toBe(true)
})

it('groups a recovery opener and steered row by the turn item key, not the provider turn id', () => {
  const thread = recoveryRow('app:bot', 'd-thread', 'thread', 'app:oc_1:om_root', {
    messageId: 'm-thread'
  })
  const home = recoveryRow('app:bot', 'd-home', 'default_dm', 'app:oc_1:dm', {
    messageId: 'm-home'
  })
  const view = {
    submissionOf: (row: { messageId: string }) =>
      row.messageId === 'm-home' ? { answeredInTurn: { turnItemId: 'item:t1' } } : undefined,
    turnOpenedBy: (id: string) => (id === 'm-thread' ? { row: { itemId: 'item:t1' } } : undefined),
    cutTurnItemId: () => undefined
  }
  expect(recoveryThreadAnsweredDmHomeMatcher([thread, home], view)(home)).toBe(true)
  expect(recoveryThreadAnsweredDmHomeMatcher([thread], view)(home)).toBe(false)
})

it('normalizes a cut turn provider id to its journal item key for suppression', () => {
  const cut = { turnId: 'provider-raw-t1', kind: 'restart' as const }
  const thread = recoveryRow('app:bot', 'd-thread', 'thread', 'app:oc_1:om_root', {
    messageId: 'm-thread',
    cut
  })
  const home = recoveryRow('app:bot', 'd-home', 'default_dm', 'app:oc_1:dm', {
    messageId: 'm-home',
    cut
  })
  const view = {
    submissionOf: () => undefined,
    turnOpenedBy: (id: string) => (id === 'm-thread' ? { row: { itemId: 'item:t1' } } : undefined),
    cutTurnItemId: (id: string) => (id === 'provider-raw-t1' ? 'item:t1' : undefined)
  }
  expect(recoveryThreadAnsweredDmHomeMatcher([thread, home], view)(home)).toBe(true)
})

it('groups claimed and steered rows of the same continuation turn by item key', () => {
  const claimedThread = recoveryRow('app:bot', 'd-thread', 'thread', 'app:oc_1:om_root', {
    messageId: 'm-thread',
    claimMessageId: 'c1'
  })
  const steeredHome = recoveryRow('app:bot', 'd-home', 'default_dm', 'app:oc_1:dm', {
    messageId: 'm-home'
  })
  const view = {
    submissionOf: (row: { messageId: string }) =>
      row.messageId === 'm-home' ? { answeredInTurn: { turnItemId: 'item:t2' } } : undefined,
    turnOpenedBy: (id: string) => (id === 'c1' ? { row: { itemId: 'item:t2' } } : undefined),
    cutTurnItemId: () => undefined
  }
  expect(recoveryThreadAnsweredDmHomeMatcher([claimedThread, steeredHome], view)(steeredHome)).toBe(
    true
  )
})

it('groups rows claimed by the same continuation message before its turn exists', () => {
  const thread = recoveryRow('app:bot', 'd-thread', 'thread', 'app:oc_1:om_root', {
    claimMessageId: 'c1'
  })
  const home = recoveryRow('app:bot', 'd-home', 'default_dm', 'app:oc_1:dm', {
    claimMessageId: 'c1'
  })
  const view = {
    submissionOf: () => undefined,
    turnOpenedBy: () => undefined,
    cutTurnItemId: () => undefined
  }
  expect(recoveryThreadAnsweredDmHomeMatcher([thread, home], view)(home)).toBe(true)
  expect(recoveryThreadAnsweredDmHomeMatcher([home], view)(home)).toBe(false)
})
