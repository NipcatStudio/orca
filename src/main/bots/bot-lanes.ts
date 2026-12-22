import { randomUUID } from 'node:crypto'
import type { Bot } from '#shared/bot-types'
import { isBotAgent } from '#shared/bot-types'
import {
  botLaneMatchesDefaults,
  mergeBotLaneDefaults,
  type BotLane,
  type BotLaneEdit
} from '#shared/bots/bot-lanes'
import { botHomeOpenable, sameBotHome, type BotHomeOf } from '#shared/bots/chats/bot-home-of'
import { withBotLaneLock } from './bot-lane-lock'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { botChatTakingMailNow } from '../runtime/rpc/methods/bots/chats/chat-reach'
import { botHomeOfChat } from './access/bot-conversation-acts-for'
import { isBotOwnChat } from './chats/bot-own-chat'
import { readAgentSessionRecordStore } from '../runtime/orchestration/addressing/session-lineage/structured-session-lineage'
import {
  botLaneState,
  botLaneView,
  laneOfChat,
  requireBotLane,
  saveBotLaneRecord
} from './bot-lane-reads'

export { botLaneState, botLaneView, laneOfChat, requireBotLane, saveBotLaneRecord }
export { resetBotLane } from './bot-lane-reset'

export async function createBotLane(
  runtime: OrcaRuntimeService,
  bot: Bot,
  homeOf: BotHomeOf,
  input: BotLaneEdit & {
    slug: string
    name: string
    purpose: string
    fromChat?: string
    keepChatAgent?: boolean
    migrateOpenItems?: boolean
  }
): Promise<BotLane> {
  return withBotLaneLock(bot.id, homeOf, input.slug, async () => {
    if (input.migrateOpenItems && !input.fromChat) {
      throw new Error('lane_chat_required')
    }
    const defaults = mergeBotLaneDefaults(undefined, input.defaults)
    if (defaults?.agent && !isBotAgent(defaults.agent)) {
      throw new Error('lane_invalid_agent')
    }
    if (input.slug === 'home') {
      throw new Error('lane_home_reserved')
    }
    if (!botHomeOpenable(bot, homeOf)) {
      throw new Error('bot_not_shared')
    }
    const chat = input.fromChat
      ? botChatTakingMailNow(runtime, bot, runtime.parts.bots.botItems.chatRootOf(input.fromChat))
      : null
    const records = readAgentSessionRecordStore()
    const record = chat && records?.getRecord(chat.sessionId)
    if (
      input.fromChat &&
      (!chat ||
        !record ||
        !records ||
        !isBotOwnChat(record, runtime.parts.orchestration.getOrchestrationDb(), records) ||
        !sameBotHome(botHomeOfChat(runtime, bot, input.fromChat), homeOf))
    ) {
      throw new Error('lane_chat_not_found')
    }
    const now = Date.now()
    const lane: BotLane = {
      id: randomUUID(),
      botId: bot.id,
      homeOf,
      slug: input.slug,
      name: input.name,
      purpose: input.purpose,
      charter: input.charter,
      defaults,
      ...(input.externalSyncDefault ? { externalSyncDefault: true } : {}),
      charterRevision: 1,
      currentChatId: input.fromChat ? runtime.parts.bots.botItems.chatRootOf(input.fromChat) : null,
      state: 'active',
      sortOrder: now,
      version: 1,
      createdAt: now,
      updatedAt: now
    }
    await saveBotLaneRecord(runtime, lane, null)
    if (input.migrateOpenItems && lane.currentChatId) {
      await runtime.parts.bots.botItems
        .store()
        .promoteChatItems(
          bot.id,
          lane.currentChatId,
          lane.id,
          homeOf === 'owner' ? null : [homeOf.accountId]
        )
    }
    let result = lane
    if (
      record &&
      !input.keepChatAgent &&
      !botLaneMatchesDefaults(bot, defaults, {
        agent: record.provider,
        model: record.options?.model?.trim() || null
      })
    ) {
      result = { ...lane, currentChatId: null, version: lane.version + 1, updatedAt: now + 1 }
      await saveBotLaneRecord(runtime, result, lane.version)
    }
    runtime.parts.bots.notifyBotsChanged?.({
      botIds: [bot.id],
      kinds: ['bot', 'chats', 'items']
    })
    return result
  })
}

export async function editBotLane(
  runtime: OrcaRuntimeService,
  bot: Bot,
  homeOf: BotHomeOf,
  slug: string,
  input: BotLaneEdit,
  archive = false
): Promise<BotLane> {
  return withBotLaneLock(bot.id, homeOf, slug, async () => {
    const lane = requireBotLane(runtime, bot.id, homeOf, slug)
    if (archive && slug === 'home') {
      throw new Error('lane_home_reserved')
    }
    if (!botHomeOpenable(bot, homeOf)) {
      throw new Error('bot_not_shared')
    }
    const nextDefaults =
      input.defaults !== undefined
        ? mergeBotLaneDefaults(lane.defaults, input.defaults)
        : lane.defaults
    if (nextDefaults?.agent && !isBotAgent(nextDefaults.agent)) {
      throw new Error('lane_invalid_agent')
    }
    if (input.defaults !== undefined) {
      input = { ...input, defaults: nextDefaults }
    }
    const changed = (
      ['name', 'purpose', 'charter', 'defaults', 'externalSyncDefault'] as const
    ).some(
      (key) => input[key] !== undefined && JSON.stringify(lane[key]) !== JSON.stringify(input[key])
    )
    const next: BotLane = {
      ...lane,
      ...input,
      state: archive ? 'archived' : 'active',
      charterRevision: lane.charterRevision + Number(changed),
      version: lane.version + 1,
      updatedAt: Date.now()
    }
    await saveBotLaneRecord(runtime, next, lane.version)
    runtime.parts.bots.notifyBotsChanged?.({ botIds: [bot.id], kinds: ['bot', 'chats', 'items'] })
    return next
  })
}
