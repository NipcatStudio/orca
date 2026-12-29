// `bots.chats.restore`: bring one archived temp chat back to the temp list; history stays.
import { BotChatRestore } from '#shared/rpc-contract/bots-params'
import { restoreBotTempChat } from '../../../../../bots/chats/bot-temp-chat-archive'
import { defineMethod, notShared } from '../../../core'
import { botNamed } from '../access/caller-bot'

export const BOT_CHATS_RESTORE_METHOD = defineMethod({
  name: 'bots.chats.restore',
  ...notShared('workspace'),
  callers: { phone: 'execution-host', teammate: 'refused' },
  params: BotChatRestore,
  handler: async (params, context) => {
    context.runtime.parts.bots.records.assertEnabled()
    const bot = botNamed(context.runtime, params.botId)
    const restored = await restoreBotTempChat(context.runtime, bot, params.chatId)
    return { bot: bot.name, chatId: restored.chatId, restored: restored.restored }
  }
})
