import { listBotLaneViews } from '../../../bots/bot-lane-views'
import { BotLaneParams, BotLanesParams } from '#shared/rpc-contract/bot-lanes-params'
import { ownerActor } from './bots/items/owner-person'
import { isAgentRpcCaller } from '../callers/rpc-caller-identity'
import { botHomeOpenable, type BotHomeOf } from '#shared/bots/chats/bot-home-of'
import { botLaneView, createBotLane, editBotLane, resetBotLane } from '../../../bots/bot-lanes'
import { requireBotLane } from '../../../bots/bot-lane-reads'
import { isBotLaneReplaceDeferredError } from '../../../bots/bot-lane-idle-guard'
import type { botHomeOfChat } from '../../../bots/access/bot-conversation-acts-for'
import { botShareScopeOf } from '../../../bots/team-share/bot-share-chats'
import { botItemPeopleOfChat } from '../../../bots/items/bot-item-access'
import { SHARE_BY_BOT } from '#shared/bots/sharing/bot-share-rpc-methods'
import { itemsAccess } from './bots/items/items-caller'
import { defineMethod, InvalidArgumentError, type RpcContext } from '../core'
import { namedOrCallerBot } from './bots/access/caller-bot'
import { scheduleBotTempChatArchiveReconcile } from '../../../bots/chats/bot-temp-chat-archive'

function scheduleLaneArchiveReconcile(
  context: RpcContext,
  chatIds: readonly (string | null | undefined)[]
): void {
  const ids = [...new Set(chatIds.filter((id): id is string => Boolean(id)))]
  scheduleBotTempChatArchiveReconcile(
    context.runtime,
    ids.length > 0 ? { chatIds: ids } : undefined
  )
}

export function botLaneCallerHome(
  context: RpcContext,
  _bot: Parameters<typeof botHomeOfChat>[1],
  callerSessionId?: string
): BotHomeOf {
  const scope = botShareScopeOf(context)
  if (scope) {
    return { accountId: scope.accountId }
  }
  const access = itemsAccess(context)
  if (access.kind === 'people' && access.accounts !== null) {
    if (access.accounts.length !== 1) {
      throw new Error('lane_access_denied')
    }
    return { accountId: access.accounts[0]! }
  }
  if (callerSessionId && context.pairedDeviceId === undefined) {
    const accounts = botItemPeopleOfChat(context.runtime, callerSessionId)
    if (accounts !== null) {
      if (accounts.length !== 1) {
        throw new Error('lane_access_denied')
      }
      return { accountId: accounts[0]! }
    }
  }
  return 'owner'
}

export function canMoveInHome(
  context: RpcContext,
  bot: Parameters<typeof botHomeOpenable>[0],
  home: BotHomeOf,
  actor?: ReturnType<typeof ownerActor>
): boolean {
  if (!context.caller || isAgentRpcCaller(context.caller) || !botHomeOpenable(bot, home)) {
    return false
  }
  const { person } = actor ?? ownerActor(context)
  return home === 'owner' ? !person : person?.accountId === home.accountId
}

export const BOT_LANE_METHODS = [
  defineMethod({
    name: 'bots.lanes',
    permission: 'workspace',
    share: SHARE_BY_BOT,
    callers: {
      phone: 'refused',
      teammate: { class: 'scoped', hostWindow: 'none', member: false }
    },
    params: BotLanesParams,
    handler: async (params, context) => {
      const { bot } = namedOrCallerBot(params, context)
      const homeOf = botLaneCallerHome(context, bot, params.callerSessionId)
      const lanes = await listBotLaneViews(context.runtime, bot, homeOf)
      const current = namedOrCallerBot(params, context).bot
      const allowed = canMoveInHome(context, current, homeOf)
      return {
        lanes: lanes.map((lane) => ({ ...lane, canMoveItems: allowed && lane.state === 'active' }))
      }
    }
  }),
  defineMethod({
    name: 'bots.lane.create',
    permission: 'workspace',
    share: SHARE_BY_BOT,
    callers: {
      phone: 'refused',
      teammate: { class: 'scoped', hostWindow: 'none', member: false }
    },
    params: BotLaneParams,
    handler: async (params, context) => {
      const { bot } = namedOrCallerBot(params, context)
      if (!params.name || !params.purpose) {
        throw new InvalidArgumentError('Missing --name or --purpose')
      }
      const created = await createBotLane(
        context.runtime,
        bot,
        botLaneCallerHome(context, bot, params.callerSessionId),
        {
          ...params,
          name: params.name,
          purpose: params.purpose
        }
      )
      scheduleLaneArchiveReconcile(context, [params.fromChat, created.currentChatId])
      return created
    }
  }),
  defineMethod({
    name: 'bots.lane.update',
    permission: 'workspace',
    share: SHARE_BY_BOT,
    callers: {
      phone: 'refused',
      teammate: { class: 'scoped', hostWindow: 'none', member: false }
    },
    params: BotLaneParams,
    handler: async (params, context) => {
      const { bot } = namedOrCallerBot(params, context)
      const homeOf = botLaneCallerHome(context, bot, params.callerSessionId)
      const { name, purpose, charter, defaults, externalSyncDefault, resetIfChanged } = params
      const updated = await editBotLane(context.runtime, bot, homeOf, params.slug, {
        ...(name !== undefined ? { name } : {}),
        ...(purpose !== undefined ? { purpose } : {}),
        ...(charter !== undefined ? { charter } : {}),
        ...(externalSyncDefault !== undefined ? { externalSyncDefault } : {}),
        ...(defaults !== undefined ? { defaults } : {})
      })
      if (resetIfChanged) {
        const view = botLaneView(context.runtime, bot, updated)
        if (view.currentSessionId && view.matchesDefaults === false) {
          try {
            const reset = await resetBotLane(context.runtime, bot, homeOf, params.slug, {
              requireIdle: true,
              expectedLaneId: updated.id,
              expectedVersion: updated.version,
              expectedChatId: updated.currentChatId,
              expectedSessionId: view.currentSessionId
            })
            scheduleLaneArchiveReconcile(context, [updated.currentChatId, reset.currentChatId])
            return reset
          } catch (error) {
            if (isBotLaneReplaceDeferredError(error)) {
              scheduleLaneArchiveReconcile(context, [updated.currentChatId])
              return { ...updated, resetDeferredBusy: true }
            }
            throw error
          }
        }
      }
      scheduleLaneArchiveReconcile(context, [updated.currentChatId])
      return updated
    }
  }),
  defineMethod({
    name: 'bots.lane.archive',
    permission: 'workspace',
    share: SHARE_BY_BOT,
    callers: {
      phone: 'refused',
      teammate: { class: 'scoped', hostWindow: 'none', member: false }
    },
    params: BotLaneParams,
    handler: async (params, context) => {
      const { bot } = namedOrCallerBot(params, context)
      const archived = await editBotLane(
        context.runtime,
        bot,
        botLaneCallerHome(context, bot, params.callerSessionId),
        params.slug,
        {},
        true
      )
      scheduleLaneArchiveReconcile(context, [archived.currentChatId])
      return archived
    }
  }),
  defineMethod({
    name: 'bots.lane.reset',
    permission: 'workspace',
    share: SHARE_BY_BOT,
    callers: {
      phone: 'refused',
      teammate: { class: 'scoped', hostWindow: 'none', member: false }
    },
    params: BotLaneParams,
    handler: async (params, context) => {
      const { bot } = namedOrCallerBot(params, context)
      const homeOf = botLaneCallerHome(context, bot, params.callerSessionId)
      const previous = requireBotLane(context.runtime, bot.id, homeOf, params.slug)
      const reset = await resetBotLane(context.runtime, bot, homeOf, params.slug, {
        handover: params.handover,
        onlyIfGone: params.onlyIfGone
      })
      scheduleLaneArchiveReconcile(context, [previous.currentChatId, reset.currentChatId])
      return botLaneView(context.runtime, bot, reset)
    }
  })
]
