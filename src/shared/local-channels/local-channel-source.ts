/** Where a connector conversation comes from. */
export const CONNECTOR_SOURCES = [
  'slack',
  'github',
  'linear',
  'discord',
  'teams',
  'telegram',
  'lark',
  'imessage',
  // Every chat app that a plugin connects; which one, says `appName` or the id.
  'plugin',
  'bridge'
] as const

const BUILT_IN_CONNECTOR_SOURCE_SET: ReadonlySet<string> = new Set(CONNECTOR_SOURCES)

/**
 * Channels hosted on this machine instead of Orca Cloud: the ones Orca ships, and the ones a
 * trusted-worker plugin contributes through `contributes.localChannels`. The pattern bounds what
 * a persisted source may ever be.
 */
export const LOCAL_CHANNEL_SOURCE_PATTERN = /^[a-z][a-z0-9_-]{1,31}$/

export function isAvailableChannelSource(source: string): boolean {
  return (
    LOCAL_CHANNEL_SOURCE_PATTERN.test(source) &&
    !BUILT_IN_CONNECTOR_SOURCE_SET.has(source) &&
    source !== 'orca' &&
    source !== 'app' &&
    source !== 'chat' &&
    !Object.hasOwn(Object.prototype, source)
  )
}
