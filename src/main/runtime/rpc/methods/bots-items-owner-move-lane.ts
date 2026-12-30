import * as z from 'zod'
import { lazyZodSchema } from '#shared/schema/lazy-zod-schema'
import { currentLaneMove } from '#shared/bots/bot-item-lane-move'
import { botItemEventId, type BotItemEvent } from '#shared/bots/items/bot-items'
import { sameBotHome } from '#shared/bots/chats/bot-home-of'
import { SHARE_BY_BOT } from '#shared/bots/sharing/bot-share-rpc-methods'
import { BotItemsOwnerMoveLane } from '#shared/rpc-contract/bots-items-params'
import type { BotItemRecord } from '../../../bots/items/bot-items-schema'
import { BOT_ITEM_MAIL_SENDER } from '#shared/bots/items/bot-item-mail-sender'
import { laneMoveAdmission } from '../../../bots/bot-item-lane-admission'
import { assertBotItemVersion } from '../../../bots/items/bot-item-version'
import { linkWords } from '../../../bots/items/bot-items-input'
import { withBotLaneLock } from '../../../bots/bot-lane-lock'
import { assertLanePeople } from '../../../bots/bot-lane-mail'
import { botLaneState, requireBotLane } from '../../../bots/bot-lanes'
import { botShareScopeOf } from '../../../bots/team-share/bot-share-chats'
import { defineMethod, type RpcContext } from '../core'
import { botLaneCallerHome, canMoveInHome } from './bot-lanes'
import { namedOrCallerBot } from './bots/access/caller-bot'
import { botItemMailId, sendBotItemMail } from './bots/items/items-mail'
import { assertItemsOfBot, ownerActor } from './bots/items/owner-person'
import { resolveItem } from './bots/items/write-support'
import { scheduleBotTempChatArchiveForItems } from '../../../bots/chats/bot-temp-chat-archive'

const HandoffPayload = lazyZodSchema(() =>
  z.object({
    laneHandoff: z.object({ itemVersion: z.number(), lastEventId: z.string() }),
    botItems: z.tuple([
      z.object({ uid: z.string(), eventId: z.string(), kind: z.literal('reassigned_lane') })
    ])
  })
)

/** The inbox can advance without an item write, even on an empty incremental page. */
export function laneReceipt(
  { runtime }: RpcContext,
  record: BotItemRecord,
  tail: BotItemEvent | undefined,
  after: number
): { laneHandoffEventId?: string } {
  const id = botItemEventId(record.lastEventId)
  if (
    !record.laneId ||
    (after !== record.lastEventId &&
      !(tail?.id === id && tail.kind === 'reassigned_lane' && tail.actor.kind === 'owner'))
  ) {
    return {}
  }
  const mail = runtime.parts.orchestration
    .getOrchestrationDb()
    .inbox.getMessageById(botItemMailId(record.lastEventId))
  if (!mail?.payload || mail.from_handle !== BOT_ITEM_MAIL_SENDER) {
    return {}
  }
  try {
    const result = HandoffPayload.safeParse(JSON.parse(mail.payload))
    if (result.success) {
      const {
        laneHandoff,
        botItems: [item]
      } = result.data
      if (
        laneHandoff.lastEventId === id &&
        laneHandoff.itemVersion === record.version &&
        item.uid === record.uid &&
        item.eventId === id
      ) {
        return { laneHandoffEventId: id }
      }
    }
  } catch {
    return {}
  }
  return {}
}

export const BOT_ITEM_OWNER_MOVE_LANE_METHOD = defineMethod({
  name: 'bots.items.owner.moveLane',
  permission: 'workspace',
  share: SHARE_BY_BOT,
  callers: {
    phone: 'refused',
    teammate: { class: 'scoped', hostWindow: 'none', member: false }
  },
  params: BotItemsOwnerMoveLane,
  handler: async (params, context) => {
    const { runtime } = context
    const { botId, laneId, laneVersion, expectedVersion } = params
    ownerActor(context)
    const scope = botShareScopeOf(context)
    if (!context.caller || (scope && scope.botId !== botId)) {
      throw new Error('lane_access_denied')
    }
    const candidate = botLaneState(runtime).lanes.find(
      (lane) => lane.id === laneId && lane.botId === botId
    )
    if (!candidate) {
      throw new Error('lane_access_denied')
    }
    return withBotLaneLock(botId, candidate.homeOf, candidate.slug, async () => {
      const store = runtime.parts.bots.botItems.store()
      const item = await resolveItem(store, params.item)
      assertItemsOfBot(botId, [item])
      assertLanePeople(candidate, item.ownerBotId, item.actsForAccounts)
      assertBotItemVersion(item, expectedVersion)
      const from = params.action === 'move' ? params.fromLaneId : laneId
      if ((item.laneId ?? null) !== from) {
        throw new Error('lane_version_conflict')
      }
      const revision = runtime.parts.bots.botItems.itemWrites.itemsRevision([item.uid])
      const links = await store.links(item.uid)
      const assertIdle = await laneMoveAdmission(runtime, item, links)
      const event = params.action === 'move' ? null : (await store.eventsBefore(item.uid, 0, 1))[0]
      const actor = ownerActor(context)
      const { bot } = namedOrCallerBot(params, context)
      const home = botLaneCallerHome(context, bot)
      const lane = requireBotLane(runtime, botId, candidate.homeOf, candidate.slug)
      if (lane.id !== laneId || lane.version !== laneVersion) {
        throw new Error('lane_version_conflict')
      }
      assertLanePeople(lane, item.ownerBotId, item.actsForAccounts)
      const state = botLaneState(runtime)
      const memberships = state.memberships.filter((entry) => entry.laneId === laneId)
      const source = state.lanes.find((entry) => entry.id === from)
      if (from && from !== laneId) {
        if (!source || source.state !== 'active' || !sameBotHome(home, source.homeOf)) {
          throw new Error('lane_access_denied')
        }
        assertLanePeople(source, botId, item.actsForAccounts)
      }
      if (
        !sameBotHome(home, lane.homeOf) ||
        !canMoveInHome(context, bot, home, actor) ||
        (home !== 'owner' && item.actsForAccounts?.length !== 1)
      ) {
        throw new Error('lane_access_denied')
      }
      context.signal?.throwIfAborted()
      if (params.action !== 'move') {
        if (
          event?.kind !== 'reassigned_lane' ||
          event.actor.kind !== 'owner' ||
          event.id !== item.lastEventId ||
          (params.action === 'handoff'
            ? params.lastEventId !== botItemEventId(event.id)
            : event.data.from !== null) ||
          !currentLaneMove(event.data, { ...lane, memberships })
        ) {
          throw new Error('lane_version_conflict')
        }
        if (params.action === 'handoff') {
          const cursor = { itemVersion: item.version, lastEventId: botItemEventId(event.id) }
          const prior = runtime.parts.orchestration
            .getOrchestrationDb()
            .inbox.getMessageById(botItemMailId(event.id))
          if (prior) {
            if (!laneReceipt(context, item, undefined, event.id).laneHandoffEventId) {
              throw new Error('lane_handoff_failed')
            }
            return cursor
          }
          const delivered = await sendBotItemMail(
            runtime,
            {
              id: event.id,
              ownerBotId: botId,
              chatId: item.chatId,
              changes: [{ item, event }]
            },
            {
              cursor,
              admit: () => {
                context.signal?.throwIfAborted()
                const current = namedOrCallerBot(params, context).bot
                if (!canMoveInHome(context, current, home)) {
                  throw new Error('lane_access_denied')
                }
                const live = requireBotLane(runtime, botId, home, lane.slug)
                if (live.id !== laneId || live.version !== laneVersion) {
                  throw new Error('lane_version_conflict')
                }
                if (!runtime.parts.bots.botItems.itemWrites.itemsUnchanged(revision)) {
                  throw new Error('lane_version_conflict')
                }
                assertIdle()
              }
            }
          )
          if (delivered !== true) {
            throw new Error('lane_handoff_failed')
          }
          return cursor
        }
      }
      assertIdle()
      const saved = await store.ownerMoveLane(
        item.uid,
        expectedVersion,
        from,
        params.action === 'move' ? lane.id : null,
        {
          laneVersion: lane.version,
          emptyAtMove: lane.currentChatId === null && memberships.length === 0,
          charterRevision: lane.charterRevision,
          fromName: source?.name,
          fromVersion: source?.version,
          toName: params.action === 'move' ? lane.name : undefined
        },
        links.map(linkWords),
        actor
      )
      runtime.parts.bots.botItems.changed([saved.item])
      await scheduleBotTempChatArchiveForItems(runtime, {
        items: [
          {
            uid: saved.item.uid,
            chatId: saved.item.chatId,
            ownerBotId: saved.item.ownerBotId
          }
        ]
      })
      return { itemVersion: saved.item.version, lastEventId: botItemEventId(saved.eventId) }
    })
  }
})
