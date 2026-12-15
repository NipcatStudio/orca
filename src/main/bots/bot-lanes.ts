import { randomUUID } from 'node:crypto'
import type { Bot } from '../../shared/bot-types'
import { isBotAgent } from '../../shared/bot-types'
import {
  botLaneMatchesDefaults,
  mergeBotLaneDefaults,
  type BotLane,
  type BotLaneEdit,
  type BotLaneStore,
  type BotLaneView
} from '../../shared/bots/bot-lanes'
import {
  botHomeActsFor,
  botHomeOpenable,
  sameBotHome,
  type BotHomeOf
} from '../../shared/bots/bot-home-of'
import { withBotLaneLock } from './bot-lane-lock'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { botChatTakingMailNow } from '../runtime/rpc/methods/bots-chats'
import { startBotSession, requireStructuredHost, botOnAgent } from './bot-chat-session'
import { closeReplacedBotChat } from './bot-chat-replacement'
import { carryQueuedMessages } from './bot-chat-queued-carry'
import { botHomeOfChat } from './bot-conversation-acts-for'
import { commitBotLaneReplacement } from './bot-lane-replacement'
import { isBotOwnChat } from './bot-own-chat'
import { readAgentSessionRecordStore } from '../runtime/orchestration/addressing/session-lineage/structured-session-lineage'
import { hostOffersNewChatAgent } from '../runtime/rpc/methods/bots-agent-choices'

export function botLaneState(runtime: OrcaRuntimeService): BotLaneStore {
  const state = runtime.requireStore().getBotLanes?.()
  if (!state) {
    throw new Error('bot_lanes_unavailable')
  }
  return state
}

export function laneOfChat(runtime: OrcaRuntimeService, chatId: string): BotLane | undefined {
  const state = botLaneState(runtime)
  const root = runtime.botItems.chatRootOf(chatId)
  const member = state.memberships.find((entry) => entry.chatId === root)
  return member && state.lanes.find((lane) => lane.id === member.laneId)
}

export function requireBotLane(
  runtime: OrcaRuntimeService,
  botId: string,
  homeOf: BotHomeOf,
  slug: string
): BotLane {
  const candidates = botLaneState(runtime).lanes.filter(
    (lane) => lane.botId === botId && sameBotHome(lane.homeOf, homeOf) && lane.slug === slug
  )
  const lane = candidates.find((entry) => entry.state === 'active')
  if (!lane) {
    throw new Error(candidates.length ? 'lane_archived' : 'lane_not_found')
  }
  return lane
}

export function botLaneView(runtime: OrcaRuntimeService, bot: Bot, lane: BotLane): BotLaneView {
  const currentSessionId = lane.currentChatId
    ? (botChatTakingMailNow(runtime, bot, lane.currentChatId)?.sessionId ?? null)
    : null
  const record = currentSessionId
    ? (readAgentSessionRecordStore()?.getRecord(currentSessionId) ?? null)
    : null
  const activeAgent = record?.provider ?? null
  const activeModel = record?.options?.model?.trim() || null
  return {
    ...lane,
    currentSessionId,
    activeAgent,
    activeModel,
    matchesDefaults: botLaneMatchesDefaults(bot, lane.defaults, {
      agent: activeAgent,
      model: activeModel
    })
  }
}

async function save(
  runtime: OrcaRuntimeService,
  lane: BotLane,
  version: number | null
): Promise<void> {
  const store = runtime.requireStore()
  if (!store.saveBotLane) {
    throw new Error('bot_lanes_unavailable')
  }
  await store.saveBotLane(lane, version)
}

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
      ? botChatTakingMailNow(runtime, bot, runtime.botItems.chatRootOf(input.fromChat))
      : null
    const records = readAgentSessionRecordStore()
    const record = chat && records?.getRecord(chat.sessionId)
    if (
      input.fromChat &&
      (!chat ||
        !record ||
        !records ||
        !isBotOwnChat(record, runtime.getOrchestrationDb(), records) ||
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
      currentChatId: input.fromChat ? runtime.botItems.chatRootOf(input.fromChat) : null,
      state: 'active',
      sortOrder: now,
      version: 1,
      createdAt: now,
      updatedAt: now
    }
    await save(runtime, lane, null)
    if (input.migrateOpenItems && lane.currentChatId) {
      await runtime.botItems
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
      await save(runtime, result, lane.version)
    }
    runtime.notifyBotsChanged?.({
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
    await save(runtime, next, lane.version)
    runtime.notifyBotsChanged?.({ botIds: [bot.id], kinds: ['bot', 'chats', 'items'] })
    return next
  })
}

export async function resetBotLane(
  runtime: OrcaRuntimeService,
  bot: Bot,
  homeOf: BotHomeOf,
  slug: string,
  options: { handover?: boolean; onlyIfGone?: boolean; expectedLaneId?: string } = {}
): Promise<BotLane> {
  return withBotLaneLock(bot.id, homeOf, slug, async () => {
    const lane = requireBotLane(runtime, bot.id, homeOf, slug)
    if (!botHomeOpenable(bot, homeOf)) {
      throw new Error('bot_not_shared')
    }
    if (options.expectedLaneId && options.expectedLaneId !== lane.id) {
      throw new Error('lane_version_conflict')
    }
    if (options.onlyIfGone && botLaneView(runtime, bot, lane).currentSessionId) {
      return lane
    }
    const defaults = lane.defaults
    if (defaults?.agent && !isBotAgent(defaults.agent)) {
      throw new Error('lane_invalid_agent')
    }
    const agent = defaults?.agent && isBotAgent(defaults.agent) ? defaults.agent : bot.agent
    const configured = botOnAgent(bot, agent)
    if (
      homeOf !== 'owner' &&
      agent !== bot.agent &&
      !(await hostOffersNewChatAgent(runtime, agent))
    ) {
      throw new Error('agent_not_offered')
    }
    const nextId = await startBotSession(
      runtime,
      {
        ...configured,
        launch: {
          ...configured.launch,
          ...(defaults?.model ? { model: defaults.model } : {}),
          ...(defaults?.effort
            ? { options: { ...configured.launch?.options, effort: defaults.effort } }
            : {})
        }
      },
      {
        background: true,
        actsFor: { actsFor: botHomeActsFor(bot, homeOf) },
        userConversationName: lane.name
      }
    )
    const oldId = lane.currentChatId
    const oldSessionId = botLaneView(runtime, bot, lane).currentSessionId ?? oldId
    const next = await commitBotLaneReplacement(
      lane,
      nextId,
      oldSessionId,
      options.handover ?? slug !== 'home',
      {
        db: runtime.getOrchestrationDb(),
        validate: () => {
          if (oldId && !sameBotHome(botHomeOfChat(runtime, bot, oldId), homeOf)) {
            throw new Error('lane_home_mismatch')
          }
        },
        save: (next) => save(runtime, next, lane.version),
        close: (id) => closeReplacedBotChat(runtime, id),
        carry: async (from, to) =>
          carryQueuedMessages(await requireStructuredHost(runtime), from, to)
      }
    )
    runtime.notifyBotsChanged?.({ botIds: [bot.id], kinds: ['bot', 'chats'] })
    return next
  })
}
