import {
  BotItemChatOpenTarget,
  type BotItemChatOpenTargetResult
} from '../../../../shared/rpc-contract/bots-items-params'
import { botItemChatOpenTarget } from '../../../bots/bot-mail-chat'
import { defineMethod } from '../core'
import { resolveItem } from './bots-items-write-support'

export const BOT_ITEMS_CHAT_OPEN_TARGET = defineMethod({
  name: 'bots.items.chatOpenTarget',
  permission: 'workspace',
  share: 'not-shared',
  params: BotItemChatOpenTarget,
  handler: async (params, { runtime }): Promise<BotItemChatOpenTargetResult> => {
    runtime.bots.assertEnabled()
    const item = await resolveItem(runtime.botItems.store(), params.item)
    const bot = runtime.bots.list().find((entry) => entry.id === item.ownerBotId)
    return { sessionId: bot ? await botItemChatOpenTarget(runtime, bot, item) : item.chatId }
  }
})
