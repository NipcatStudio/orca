import { BotItemsOwnerExternalSync } from '#shared/rpc-contract/bots-items-params'
import { SHARE_BY_BOT } from '#shared/bots/sharing/bot-share-rpc-methods'
import { defineMethod } from '../core'
import { ownerActor, assertItemsOfBot } from './bots/items/owner-person'
import { resolveItem } from './bots/items/write-support'
import { ownerViews } from './bots/items/owner-reads'
import { botItemsForClient } from './bots/items/waiting-compat'

export const BOT_ITEM_OWNER_EXTERNAL_SYNC_METHOD = defineMethod({
  name: 'bots.items.owner.externalSync',
  permission: 'workspace',
  share: SHARE_BY_BOT,
  callers: {
    phone: 'execution-host',
    teammate: { class: 'scoped', hostWindow: 'none', member: false }
  },
  params: BotItemsOwnerExternalSync,
  handler: async (params, context) => {
    const actor = ownerActor(context)
    const { botItems } = context.runtime.parts.bots
    const store = botItems.store()
    const record = await resolveItem(store, params.item)
    assertItemsOfBot(params.botId, [record])
    const item = await store.ownerExternalSync(
      record.uid,
      params.botId,
      params.expectedVersion,
      params.externalSync,
      actor
    )
    botItems.changed([item])
    const views = await ownerViews(context, params.botId, [item], false, true)
    return { item: botItemsForClient(views, context)[0]! }
  }
})
