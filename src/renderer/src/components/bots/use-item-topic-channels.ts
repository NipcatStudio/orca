import { useBotChannelCatalog } from '@/lib/bot-channel-state'
import { BOTS_ITEM_EXTERNAL_SYNC_CAPABILITY } from '../../../../shared/bot-runtime-capabilities'
import type { Bot } from '../../../../shared/bot-types'
import { itemTopicChannels } from '../../../../shared/bots/bot-item-topic-channels'
import { botHostTakes } from './bot-host-capability'

export function useItemTopicChannels(bot: Bot) {
  const supported = botHostTakes(bot, BOTS_ITEM_EXTERNAL_SYNC_CAPABILITY)
  const catalog = useBotChannelCatalog(supported && bot.localChannels ? bot : null)
  const names =
    supported && catalog.status === 'ready'
      ? itemTopicChannels(bot, catalog.channels)
          .map((channel) => channel.displayName)
          .join(', ')
      : ''
  return { supported, names }
}
