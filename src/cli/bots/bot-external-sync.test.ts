import { expect, it } from 'vitest'
import { externalSyncFlag } from './bot-external-sync'
import { BOT_ITEM_COMMAND_SPECS } from '../specs/bot-items'
import { BOT_LANE_COMMAND_SPECS } from '../specs/bot-lanes'

it('accepts on/off for lanes and also inherit for individual items', () => {
  const parse = (target: 'lane' | 'item', value: string) =>
    externalSyncFlag(new Map([['external-sync', value]]), target)
  expect(parse('lane', 'on')).toEqual({ externalSyncDefault: true })
  expect(parse('lane', 'off')).toEqual({ externalSyncDefault: false })
  expect(() => parse('lane', 'inherit')).toThrow('--external-sync')
  for (const externalSync of ['on', 'off', 'inherit']) {
    expect(parse('item', externalSync)).toEqual({ externalSync })
  }
  expect(() => parse('item', 'yes')).toThrow('--external-sync')
  const commands = [...BOT_ITEM_COMMAND_SPECS, ...BOT_LANE_COMMAND_SPECS]
  expect(
    commands
      .filter((cmd) => cmd.allowedFlags.includes('external-sync'))
      .map((cmd) => cmd.path.join(' '))
      .sort()
  ).toEqual(['bot item add', 'bot item set', 'bot lane create', 'bot lane update'])
})
