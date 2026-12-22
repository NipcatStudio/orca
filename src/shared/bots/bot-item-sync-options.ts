import type { BotItem, BotItemExternalSync } from './items/bot-items'

type Translate = (key: string, fallback: string, values?: Record<string, unknown>) => string

export function botItemSyncOptions(
  value: BotItemExternalSync,
  lane: BotItem['lane'],
  channels: string,
  t: Translate
) {
  const defaultOn = lane?.externalSyncDefault === true
  const status =
    value === 'on'
      ? t('bots.items.sync.on', 'On')
      : value === 'off'
        ? t('bots.items.sync.off', 'Off')
        : defaultOn
          ? t('bots.items.sync.laneOn', 'Lane on')
          : t('bots.items.sync.laneOff', 'Lane off')
  const name = lane?.name ?? t('bots.items.sync.noLane', 'No lane')
  return {
    enabled: value === 'on' || (value === 'inherit' && defaultOn),
    status,
    choices: [
      {
        value: 'on',
        label: t('bots.items.sync.enable', 'Turn on sync'),
        hint: t('bots.items.sync.send', 'Sync to {{channels}}', { channels })
      },
      {
        value: 'inherit',
        label: t('bots.items.sync.follow', 'Use lane default'),
        hint: defaultOn
          ? t('bots.items.sync.defaultOn', '{{name}} · On by default', { name })
          : t('bots.items.sync.defaultOff', '{{name}} · Off by default', { name })
      },
      {
        value: 'off',
        label: t('bots.items.sync.disable', 'Turn off sync'),
        hint: t('bots.items.sync.stop', 'Stop syncing and remove any linked external topic.')
      }
    ] as const
  }
}
