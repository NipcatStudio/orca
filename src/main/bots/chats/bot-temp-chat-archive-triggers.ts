// Targeted item triggers: find the automation-linked conversations a changed item concerns.
import { isOrcaSessionId } from '#shared/agent-session/identity/orca-session-address'
import { createChatOrcaSessionIdResolver } from '../../runtime/orchestration/addressing/session-lineage/canonical-orca-session-id'
import { readAgentSessionRecordStore } from '../../runtime/orchestration/addressing/session-lineage/structured-session-lineage'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import type { BotItemsRemote } from '../items/bot-items-ops'
import { automationIdsByChat } from './bot-temp-chat-archive-scan'
import { scheduleBotTempChatArchiveReconcile } from './bot-temp-chat-archive-scheduler'

type BotTempChatArchiveItemTrigger = {
  uid: string
  chatId?: string | null
  ownerBotId?: string | null
}

/** Schedules the item's own chat and the chats of automations it links; a bot sweep catches missing links. */
export async function scheduleBotTempChatArchiveForItems(
  runtime: OrcaRuntimeService,
  input: {
    items?: readonly BotTempChatArchiveItemTrigger[]
    chatIds?: readonly (string | null | undefined)[]
    botIds?: readonly (string | null | undefined)[]
  }
): Promise<void> {
  const chatIds = new Set<string>(
    input.chatIds?.filter((id): id is string => typeof id === 'string' && id.trim() !== '') ?? []
  )
  const botIds = new Set<string>(
    input.botIds?.filter((id): id is string => typeof id === 'string' && id.trim() !== '') ?? []
  )
  const items = input.items ?? []
  for (const item of items) {
    if (item.chatId) {
      chatIds.add(item.chatId)
    }
    if (item.ownerBotId) {
      botIds.add(item.ownerBotId)
    }
  }
  const itemUids = [...new Set(items.map((item) => item.uid).filter(Boolean))]
  if (itemUids.length === 0) {
    schedule(runtime, chatIds, botIds, botIds.size > 0)
    return
  }
  let incomplete = false
  let hasUrlLinks = false
  const automationIds = new Set<string>()
  let store: BotItemsRemote | null = null
  try {
    store = (await runtime.parts.bots.botItems?.existingStore?.(false)) ?? null
  } catch {
    store = null
  }
  if (!store || typeof store.links !== 'function') {
    incomplete = true
  } else {
    const linksOf = store.links.bind(store)
    const linkGroups = await Promise.all(
      itemUids.map((uid) =>
        linksOf(uid).catch(() => {
          incomplete = true
          return []
        })
      )
    )
    for (const links of linkGroups) {
      for (const link of links) {
        if (link.kind === 'automation') {
          automationIds.add(link.ref)
        } else if (link.kind === 'url' || /^https?:\/\//i.test(link.ref)) {
          hasUrlLinks = true
        }
      }
    }
  }
  if (automationIds.size > 0) {
    const rootsByAutomation = new Map<string, Set<string>>()
    const rootOf = conversationRoot(runtime)
    const add = (automationId: string, chatId: string | null | undefined): void => {
      if (!chatId || !automationIds.has(automationId)) {
        return
      }
      const roots = rootsByAutomation.get(automationId) ?? new Set<string>()
      for (const id of [chatId, rootOf(chatId)]) {
        if (isOrcaSessionId(id)) {
          roots.add(id)
        }
      }
      rootsByAutomation.set(automationId, roots)
    }
    let db: ReturnType<
      OrcaRuntimeService['parts']['orchestration']['getExistingOrchestrationDb']
    > | null = null
    try {
      db = runtime.parts.orchestration.getExistingOrchestrationDb()
    } catch {
      db = null
    }
    const reversed = db?.botConversationActsFor as
      | {
          listBotConversationRootsByAutomation?: (ids: readonly string[]) => Map<string, string[]>
        }
      | undefined
    if (typeof reversed?.listBotConversationRootsByAutomation === 'function') {
      try {
        for (const [automationId, roots] of reversed.listBotConversationRootsByAutomation([
          ...automationIds
        ])) {
          for (const root of roots) {
            add(automationId, root)
          }
        }
      } catch {
        // Current runs below may still resolve every linked automation.
      }
    }
    const records = readAgentSessionRecordStore()
    const rootResolver = records ? createChatOrcaSessionIdResolver(records) : null
    const bots = runtime.parts.bots.records.list()
    const relevantBots = botIds.size > 0 ? bots.filter((bot) => botIds.has(bot.id)) : bots
    for (const bot of relevantBots) {
      let byChat: Map<string, Set<string>>
      try {
        byChat = automationIdsByChat(runtime, bot, rootResolver ?? rootOf)
      } catch {
        incomplete = true
        continue
      }
      for (const [chatId, ids] of byChat) {
        for (const automationId of ids) {
          add(automationId, chatId)
        }
      }
    }
    for (const automationId of automationIds) {
      const roots = rootsByAutomation.get(automationId)
      if (!roots || roots.size === 0) {
        incomplete = true
        continue
      }
      for (const root of roots) {
        chatIds.add(root)
      }
    }
  }
  const fallbackSweep = incomplete || hasUrlLinks
  if (fallbackSweep && botIds.size === 0) {
    for (const bot of runtime.parts.bots.records.list()) {
      botIds.add(bot.id)
    }
  }
  schedule(runtime, chatIds, botIds, fallbackSweep)
}

function conversationRoot(runtime: OrcaRuntimeService): (id: string) => string {
  const records = readAgentSessionRecordStore()
  if (records) {
    return createChatOrcaSessionIdResolver(records)
  }
  return (id) => runtime.parts.bots.botItems?.chatRootOf?.(id) ?? id
}

function schedule(
  runtime: OrcaRuntimeService,
  chatIds: ReadonlySet<string>,
  botIds: ReadonlySet<string>,
  botFallback: boolean
): void {
  const options = {
    ...(chatIds.size > 0 ? { chatIds: [...chatIds] } : {}),
    ...(botFallback && botIds.size > 0 ? { botIds: [...botIds] } : {})
  }
  if (Object.keys(options).length === 0) {
    scheduleBotTempChatArchiveReconcile(runtime)
    return
  }
  scheduleBotTempChatArchiveReconcile(runtime, options)
}
