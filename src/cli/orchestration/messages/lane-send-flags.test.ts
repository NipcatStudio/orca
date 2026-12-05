import { expect, it } from 'vitest'
import { assertLaneSendFlags } from './lane-send-flags'

const flags = (entries: Record<string, string | boolean>) => new Map(Object.entries(entries))

it('enforces --lane flag mutual exclusion and rejects cross-host sends', () => {
  expect(() =>
    assertLaneSendFlags(flags({ to: 'bot:helper', lane: 'tools', 'on-client': 'mac' }))
  ).toThrow(/--on-client with --lane/)
  expect(() => assertLaneSendFlags(flags({ to: 'bot:helper', lane: 'tools', on: 'mac' }))).toThrow(
    /--on-client with --lane/
  )
  expect(() =>
    assertLaneSendFlags(flags({ to: 'bot:helper', lane: 'tools', chat: 'chat-1' }))
  ).toThrow(/mutually exclusive/)
  expect(() => assertLaneSendFlags(flags({ to: 'bot:helper', lane: 'tools', item: '1' }))).toThrow(
    /mutually exclusive/
  )
  expect(() => assertLaneSendFlags(flags({ to: 'dispatch:ctx_1', lane: 'tools' }))).toThrow(
    /requires --to bot:<name>/
  )
  expect(() => assertLaneSendFlags(flags({ to: 'bot:helper', lane: 'tools' }))).not.toThrow()
})
