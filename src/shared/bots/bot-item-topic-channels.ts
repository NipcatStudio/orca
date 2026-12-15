import type { Bot } from '../bot-types'
import type { LocalChannelDescriptor } from '../connectors/local-channel-contract'

export function itemTopicChannels(
  bot: Pick<Bot, 'localChannels'>,
  catalog: readonly LocalChannelDescriptor[]
): { source: string; displayName: string }[] {
  return catalog
    .filter(({ source, capabilities }) => {
      const config = bot.localChannels?.[source]
      return (
        capabilities.itemTopics === true &&
        config !== undefined &&
        Object.hasOwn(bot.localChannels ?? {}, source) &&
        config.enabled !== false
      )
    })
    .map(({ source, displayName }) => ({ source, displayName }))
}
