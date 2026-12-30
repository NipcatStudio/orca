// The Bot Items and attachments a channel's plugin worker reaches: the same rows Orca's own lists
// draw, and the store a comment's images live in. The worker owns its channel's topic table; core
// owns the items, so neither has to know the other's persistence.
import { readFile } from 'node:fs/promises'
import { extname } from 'node:path'
import { BOT_ITEM_OPEN_STATUSES, BOT_ITEM_STATUSES } from '#shared/bots/items/bot-items'
import type {
  PluginChannelAttachmentInput,
  PluginChannelBotItemEventRow,
  PluginChannelBotItemRow
} from '#shared/plugins/workers/plugin-host-api-channel-bridge'
import type { BotItemsRemote } from '../../bots/items/bot-items-ops'
import type { BotItemRecord } from '../../bots/items/bot-items-schema'
import { parseAgentSessionAttachmentStorePath } from '../../native-chat/agent-session-attachments/agent-session-attachment-references'
import type { AgentSessionAttachmentStore } from '../../native-chat/agent-session-attachments/agent-session-attachment-store'
import { getAgentSessionAttachmentStore } from '../../native-chat/agent-session-attachments/agent-session-attachment-store-registry'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import type { PluginChannelBridgeHostServices } from '../workers/host-api/plugin-host-channel-bridge-method-bindings'

const IMAGE_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp'
}

function rowOf(item: BotItemRecord): PluginChannelBotItemRow {
  return {
    uid: item.uid,
    number: item.number,
    ownerBotId: item.ownerBotId,
    chatId: item.chatId,
    laneId: item.laneId,
    externalSync: item.externalSync ?? 'inherit',
    source: item.source,
    title: item.title,
    description: item.description,
    doneMeans: item.doneMeans,
    status: item.status,
    questionEvent: item.questionEvent,
    waitEvent: item.waitEvent,
    snoozedUntil: item.snoozedUntil,
    lastEventId: item.lastEventId,
    lastActivityAt: item.lastActivityAt,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    closedAt: item.closedAt
  }
}

function extensionOf(name: string, mimeType: string | undefined): string {
  const known = extname(name).toLowerCase()
  if (IMAGE_MIME[known]) {
    return known
  }
  const byMime = Object.entries(IMAGE_MIME).find(([, mime]) => mime === mimeType)
  return byMime ? byMime[0] : '.bin'
}

/** Commits a worker's bytes into Orca's attachment store, so a comment or a card can name them. */
async function storeAttachments(
  runtime: OrcaRuntimeService,
  files: readonly PluginChannelAttachmentInput[]
): Promise<string[]> {
  await runtime.parts.chatHost.ensureStructuredAgentSessionHost().catch(() => undefined)
  const store = getAgentSessionAttachmentStore()
  if (!store) {
    throw new Error('this host has no attachment store')
  }
  const paths: string[] = []
  for (const file of files) {
    const bytes = Buffer.from(file.bytes, 'base64')
    const image =
      file.mimeType?.startsWith('image/') === true ||
      IMAGE_MIME[extname(file.name).toLowerCase()] !== undefined
    if (!image) {
      paths.push(await store.storeFile(file.name, bytes))
      continue
    }
    const path = store.storeContent(bytes, extensionOf(file.name, file.mimeType))
    // Its bytes land in the background; a comment naming it waits for them.
    await store.whenWritten(path)
    paths.push(path)
  }
  return paths
}

/** Only the store's own committed files: a worker never reads an arbitrary path through this. */
async function readStoredAttachment(
  store: AgentSessionAttachmentStore,
  path: string
): Promise<{ bytes: string; name: string; mimeType?: string }> {
  const stored = parseAgentSessionAttachmentStorePath(store.rootDir, path)
  if (!stored) {
    throw new Error('that file is not in this host’s attachment store')
  }
  await store.whenWritten(path)
  const bytes = await readFile(path)
  const mimeType = IMAGE_MIME[extname(path).toLowerCase()]
  return {
    bytes: bytes.toString('base64'),
    name: stored.name,
    ...(mimeType ? { mimeType } : {})
  }
}

export type PluginChannelBotItemsDeps = {
  runtime: OrcaRuntimeService
  requirePlugin: (pluginKey: string) => void
  /** Whether this Bot's configuration runs a channel the calling plugin hosts. */
  botRunsPlugin: (pluginKey: string, botId: string) => boolean
  /** Whether the Bot that owns an item runs a channel the calling plugin hosts. */
  itemRunsPlugin: (pluginKey: string, item: BotItemRecord) => boolean
  items: () => BotItemsRemote
  lanes: (botId: string) => readonly Record<string, unknown>[]
}

function requireBot(deps: PluginChannelBotItemsDeps, pluginKey: string, botId: string) {
  if (!deps.botRunsPlugin(pluginKey, botId)) {
    throw new Error(`this plugin hosts no channel Bot ${botId} runs`)
  }
  const bot = deps.runtime.parts.bots.records.list().find((entry) => entry.id === botId)
  if (!bot) {
    throw new Error(`no Bot named ${botId}`)
  }
  return bot
}

/**
 * The items half of the channel host services: reads for a topic's card and cursor, and the owner's
 * writes a channel's replies become. Ownership is checked on every call, so a worker only touches
 * Bots that already run the channel it hosts.
 */
export function pluginChannelBotItems(
  deps: PluginChannelBotItemsDeps
): Pick<
  PluginChannelBridgeHostServices,
  | 'listItems'
  | 'getItem'
  | 'itemEvents'
  | 'itemViews'
  | 'botLanes'
  | 'addItem'
  | 'setItemExternalSync'
  | 'commentItem'
  | 'storeAttachments'
  | 'readAttachment'
> {
  const ownedItem = async (pluginKey: string, itemUid: string): Promise<BotItemRecord> => {
    const item = await deps.items().get(itemUid)
    if (!item || !deps.itemRunsPlugin(pluginKey, item)) {
      throw new Error(`no item ${itemUid} belongs to a Bot this plugin serves`)
    }
    return item
  }
  const imagePaths = async (
    paths: readonly string[] | undefined,
    inline: readonly PluginChannelAttachmentInput[] | undefined
  ): Promise<string[]> => [
    ...(paths ?? []),
    ...(inline && inline.length > 0 ? await storeAttachments(deps.runtime, inline) : [])
  ]

  return {
    async listItems({ pluginKey, botId, limit, cursor, openOnly }) {
      requireBot(deps, pluginKey, botId)
      const listed = await deps.items().list({
        botId,
        statuses: openOnly ? BOT_ITEM_OPEN_STATUSES : BOT_ITEM_STATUSES,
        limit,
        ...(cursor ? { cursor } : {})
      })
      return { items: listed.items.map(rowOf) }
    },
    async getItem({ pluginKey, itemUid }) {
      return { item: rowOf(await ownedItem(pluginKey, itemUid)) }
    },
    async itemEvents({ pluginKey, itemUid, afterEventId, limit }) {
      await ownedItem(pluginKey, itemUid)
      const events = await deps.items().events(itemUid, afterEventId, limit)
      return {
        events: events.map((event): PluginChannelBotItemEventRow => ({
          id: event.id,
          kind: event.kind,
          actor: event.actor,
          data: event.data,
          at: event.createdAt
        }))
      }
    },
    async itemViews({ pluginKey, itemUids }) {
      const records: BotItemRecord[] = []
      for (const itemUid of itemUids) {
        records.push(await ownedItem(pluginKey, itemUid))
      }
      return { items: await deps.runtime.parts.bots.botItems.views(records) }
    },
    async botLanes({ pluginKey, botId }) {
      requireBot(deps, pluginKey, botId)
      return { lanes: [...deps.lanes(botId)] }
    },
    async addItem({
      pluginKey,
      botId,
      laneId,
      externalSync,
      title,
      text,
      imagePaths: paths,
      images,
      requestId
    }) {
      const bot = requireBot(deps, pluginKey, botId)
      const sessionId = laneId
        ? (
            await (
              await import('../../bots/bot-lane-mail')
            ).laneMailTarget(deps.runtime, bot, laneId, null, 'owner', true)
          ).sessionId
        : await (
            await import('../../bots/chats/bot-chat-session')
          )
            .runtimeBotChats(deps.runtime)
            .ensure(bot.id, 'owner')
      const chatId = deps.runtime.parts.bots.botItems.chatRootOf(sessionId)
      const store = deps.items()
      const stored = await imagePaths(paths, images)
      const created = await store.add(
        {
          ownerBotId: bot.id,
          chatId,
          laneId:
            laneId ?? (await import('../../bots/bot-lanes')).laneOfChat(deps.runtime, chatId)?.id,
          externalSync,
          source: { kind: 'thread', title },
          title,
          status: 'working',
          links: []
        },
        { kind: 'bot', botId: bot.id, chatId }
      )
      const comment = await (
        await import('../../runtime/rpc/methods/bots/items/owner-comment')
      ).submitOwnerItemComment(
        deps.runtime,
        {
          botId: bot.id,
          item: created.uid,
          text,
          ...(stored.length > 0 ? { images: stored } : {}),
          ...(requestId ? { requestId } : {})
        },
        { kind: 'owner' },
        false,
        { kind: 'plugin-channel', pluginKey }
      )
      return { itemUid: created.uid, eventId: comment.eventId }
    },
    async setItemExternalSync({ pluginKey, itemUid, externalSync }) {
      const owned = await ownedItem(pluginKey, itemUid)
      const item = await deps
        .items()
        .ownerExternalSync(owned.uid, owned.ownerBotId, owned.version, externalSync, {
          kind: 'owner'
        })
      deps.runtime.parts.bots.botItems.changed([item])
      return { item: rowOf(item) }
    },
    async commentItem({
      pluginKey,
      botId,
      itemUid,
      text,
      imagePaths: paths,
      images,
      requestId,
      questionId
    }) {
      const item = await ownedItem(pluginKey, itemUid)
      const stored = await imagePaths(paths, images)
      const comment = await (
        await import('../../runtime/rpc/methods/bots/items/owner-comment')
      ).submitOwnerItemComment(
        deps.runtime,
        {
          botId,
          item: item.uid,
          text,
          ...(stored.length > 0 ? { images: stored } : {}),
          ...(requestId ? { requestId } : {}),
          ...(questionId ? { questionId } : {})
        },
        { kind: 'owner' },
        false,
        { kind: 'plugin-channel', pluginKey }
      )
      return { eventId: comment.eventId }
    },
    async storeAttachments({ pluginKey, files }) {
      deps.requirePlugin(pluginKey)
      return { paths: await storeAttachments(deps.runtime, files) }
    },
    async readAttachment({ pluginKey, path }) {
      deps.requirePlugin(pluginKey)
      const store = getAgentSessionAttachmentStore()
      if (!store) {
        throw new Error('this host has no attachment store')
      }
      return await readStoredAttachment(store, path)
    }
  }
}
