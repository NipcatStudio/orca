import { z } from 'zod'
import { BOT_ITEM_STATUSES } from '../../bots/bot-items'
import { lazyZodSchema } from '../../schema/lazy-zod-schema'
import { spec, WORKER_ONLY } from './plugin-host-method-spec'

/**
 * Host API 1.12 `channel.botItems.*` and `channel.attachments.*`: the Bot Items a topics bridge
 * reads and writes, and the attachment store its comments' images live in. The bridge owns its
 * channel's topic table; core owns the items, so neither carries the other's persistence.
 */

/** The minor the Bot Items and attachment methods arrived in. */
export const PLUGIN_CHANNEL_ITEM_SINCE = 12
export const PLUGIN_CHANNEL_ITEM_PAGE_MAX = 200

const botItemUid = lazyZodSchema(() => z.string().min(1).max(128))
const botId = lazyZodSchema(() => z.string().min(1).max(128))

/** A stored item row: what a topics bridge reads to title its topic and pick its status. */
const botItemRow = lazyZodSchema(() =>
  z.object({
    uid: z.string(),
    number: z.number().int(),
    ownerBotId: z.string(),
    chatId: z.string(),
    laneId: z.string().nullable().optional(),
    externalSync: z.enum(['inherit', 'on', 'off']).optional(),
    source: z.object({
      kind: z.enum(['home', 'chat', 'thread', 'automation']),
      title: z.string().nullable()
    }),
    title: z.string(),
    description: z.string().nullable(),
    doneMeans: z.string().nullable(),
    status: z.enum(BOT_ITEM_STATUSES),
    questionEvent: z.number().int().nullable(),
    waitEvent: z.number().int().nullable(),
    snoozedUntil: z.number().nullable(),
    lastEventId: z.number().int(),
    lastActivityAt: z.number(),
    createdAt: z.number(),
    updatedAt: z.number(),
    closedAt: z.number().nullable()
  })
)

const botItemEvent = lazyZodSchema(() =>
  z.object({
    /** The numeric id a bridge keeps as its sync cursor. */
    id: z.number().int(),
    kind: z.string(),
    actor: z.record(z.string(), z.unknown()),
    data: z.record(z.string(), z.unknown()),
    at: z.number()
  })
)

const botItemsListParams = lazyZodSchema(() =>
  z.strictObject({
    botId,
    limit: z.number().int().min(1).max(PLUGIN_CHANNEL_ITEM_PAGE_MAX).default(50),
    cursor: z.strictObject({ at: z.number().int(), number: z.number().int() }).optional(),
    /** Only items still open; false lists every status. */
    openOnly: z.boolean().default(true)
  })
)
const botItemsListResult = lazyZodSchema(() => z.object({ items: z.array(botItemRow) }))

const botItemsGetParams = lazyZodSchema(() => z.strictObject({ itemUid: botItemUid }))
const botItemsGetResult = lazyZodSchema(() => z.object({ item: botItemRow.nullable() }))

const botItemsEventsParams = lazyZodSchema(() =>
  z.strictObject({
    itemUid: botItemUid,
    afterEventId: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(PLUGIN_CHANNEL_ITEM_PAGE_MAX).default(50)
  })
)
const botItemsEventsResult = lazyZodSchema(() => z.object({ events: z.array(botItemEvent) }))

const botItemsViewsParams = lazyZodSchema(() =>
  z.strictObject({ itemUids: z.array(botItemUid).min(1).max(PLUGIN_CHANNEL_ITEM_PAGE_MAX) })
)
const botItemsViewsResult = lazyZodSchema(() =>
  z.object({ items: z.array(z.record(z.string(), z.unknown())) })
)

const botItemsLanesParams = lazyZodSchema(() => z.strictObject({ botId }))
const botItemsLanesResult = lazyZodSchema(() =>
  z.object({ lanes: z.array(z.record(z.string(), z.unknown())) })
)

const channelAttachment = lazyZodSchema(() =>
  z.strictObject({
    name: z.string().min(1).max(200),
    /** Base64: a worker's bytes cross the boundary as text, so nothing coerces them. */
    bytes: z
      .string()
      .min(1)
      .max(64 * 1024 * 1024),
    mimeType: z.string().min(1).max(128).optional()
  })
)

const botItemsCommentParams = lazyZodSchema(() =>
  z.strictObject({
    botId,
    itemUid: botItemUid,
    text: z.string().max(200_000),
    /** Files this host already holds, as `channel.attachments.store` answered them. */
    imagePaths: z.array(z.string().min(1).max(4096)).max(16).optional(),
    /** Or inline, when the worker holds the bytes and not a path. */
    images: z.array(channelAttachment).max(16).optional(),
    /** Idempotency: a retried comment with the same id is written once. */
    requestId: z.string().min(1).max(256).optional(),
    questionId: z.string().min(1).max(128).optional()
  })
)
const botItemsCommentResult = lazyZodSchema(() =>
  z.object({ eventId: z.number().int().nullable() })
)

const botItemsAddParams = lazyZodSchema(() =>
  z.strictObject({
    botId,
    /** The Lane the item opens in; without one it opens in the Bot's own chat. */
    laneId: z.string().min(1).max(128).nullable().default(null),
    externalSync: z.enum(['inherit', 'on', 'off']).optional(),
    title: z.string().min(1).max(200),
    /** The first owner comment, written with the item so a topic is never empty. */
    text: z.string().min(1).max(200_000),
    imagePaths: z.array(z.string().min(1).max(4096)).max(16).optional(),
    images: z.array(channelAttachment).max(16).optional(),
    requestId: z.string().min(1).max(256).optional()
  })
)
const botItemsAddResult = lazyZodSchema(() =>
  z.object({ itemUid: z.string(), eventId: z.number().int().nullable() })
)

const attachmentsStoreParams = lazyZodSchema(() =>
  z.strictObject({ files: z.array(channelAttachment).min(1).max(16) })
)
const attachmentsStoreResult = lazyZodSchema(() => z.object({ paths: z.array(z.string()) }))

const attachmentsReadParams = lazyZodSchema(() =>
  z.strictObject({ path: z.string().min(1).max(4096) })
)
const attachmentsReadResult = lazyZodSchema(() =>
  z.object({ bytes: z.string(), name: z.string(), mimeType: z.string().optional() })
)

export const PLUGIN_CHANNEL_ITEM_API = {
  'channel.botItems.list': spec({
    summary:
      'One Bot’s items as stored, newest activity first: what a topics bridge syncs when it opens a group.',
    since: PLUGIN_CHANNEL_ITEM_SINCE,
    scope: 'bot-channel',
    capability: 'bots:channel',
    mutation: false,
    surfaces: WORKER_ONLY,
    params: botItemsListParams,
    result: botItemsListResult
  }),
  'channel.botItems.get': spec({
    summary: 'One item as stored, or null once it is gone.',
    since: PLUGIN_CHANNEL_ITEM_SINCE,
    scope: 'bot-channel',
    capability: 'bots:channel',
    mutation: false,
    surfaces: WORKER_ONLY,
    params: botItemsGetParams,
    result: botItemsGetResult
  }),
  'channel.botItems.events': spec({
    summary:
      'An item’s events after a cursor, oldest first; the ids are the cursor a bridge stores per topic.',
    since: PLUGIN_CHANNEL_ITEM_SINCE,
    scope: 'bot-channel',
    capability: 'bots:channel',
    mutation: false,
    surfaces: WORKER_ONLY,
    params: botItemsEventsParams,
    result: botItemsEventsResult
  }),
  'channel.botItems.views': spec({
    summary:
      'The item views Orca’s own lists draw (links and lane joined), for rendering a topic’s card.',
    since: PLUGIN_CHANNEL_ITEM_SINCE,
    scope: 'bot-channel',
    capability: 'bots:channel',
    mutation: false,
    surfaces: WORKER_ONLY,
    params: botItemsViewsParams,
    result: botItemsViewsResult
  }),
  'channel.botItems.lanes': spec({
    summary: 'One Bot’s Lanes, as its items may name them.',
    since: PLUGIN_CHANNEL_ITEM_SINCE,
    scope: 'bot-channel',
    capability: 'bots:channel',
    mutation: false,
    surfaces: WORKER_ONLY,
    params: botItemsLanesParams,
    result: botItemsLanesResult
  }),
  'channel.botItems.add': spec({
    summary:
      'Opens an item in one of this Bot’s Lanes (or its chat) with the owner’s first comment, as a topic’s first message would.',
    since: PLUGIN_CHANNEL_ITEM_SINCE,
    scope: 'bot-channel',
    capability: 'bots:channel',
    mutation: true,
    surfaces: WORKER_ONLY,
    params: botItemsAddParams,
    paramsSince: { externalSync: 13 },
    result: botItemsAddResult
  }),
  'channel.botItems.setExternalSync': spec({
    summary: 'Set the external sync policy of an open item owned by a Bot running this channel.',
    since: 13,
    scope: 'bot-channel',
    capability: 'bots:channel',
    mutation: true,
    surfaces: WORKER_ONLY,
    params: lazyZodSchema(() =>
      z.strictObject({ itemUid: botItemUid, externalSync: z.enum(['inherit', 'on', 'off']) })
    ),
    result: lazyZodSchema(() => z.object({ item: botItemRow }))
  }),
  'channel.botItems.comment': spec({
    summary:
      'Writes a comment on one of this Bot’s items as its owner: a reply that arrived on the channel, with its images.',
    since: PLUGIN_CHANNEL_ITEM_SINCE,
    scope: 'bot-channel',
    capability: 'bots:channel',
    mutation: true,
    surfaces: WORKER_ONLY,
    params: botItemsCommentParams,
    result: botItemsCommentResult
  }),
  'channel.attachments.store': spec({
    summary:
      'Commits a channel’s files into Orca’s own attachment store and answers their paths, so a comment or a card can name them.',
    since: PLUGIN_CHANNEL_ITEM_SINCE,
    scope: 'bot-channel',
    capability: 'bots:channel',
    mutation: true,
    surfaces: WORKER_ONLY,
    params: attachmentsStoreParams,
    result: attachmentsStoreResult
  }),
  'channel.attachments.read': spec({
    summary:
      'Reads back a file Orca’s attachment store holds, so a comment’s image can be uploaded to the channel.',
    since: PLUGIN_CHANNEL_ITEM_SINCE,
    scope: 'bot-channel',
    capability: 'bots:channel',
    mutation: false,
    surfaces: WORKER_ONLY,
    params: attachmentsReadParams,
    result: attachmentsReadResult
  })
} as const

export type PluginChannelItemApi = typeof PLUGIN_CHANNEL_ITEM_API

/** A stored item row as `channel.botItems.get`/`list` answer it. */
export type PluginChannelBotItemRow = z.infer<typeof botItemRow>
/** One item event, with the numeric id a bridge keeps as its cursor. */
export type PluginChannelBotItemEventRow = z.infer<typeof botItemEvent>
/** A file a worker hands Orca, or one it asks back. */
export type PluginChannelAttachmentInput = z.infer<typeof channelAttachment>
