import type { Bot } from '../../shared/bot-types'
import type { BotLane, BotLaneStore } from '../../shared/bots/bot-lanes'
import { chatIsIdle } from '../external-conversations/external-conversation-chat'
import { isUnsettledQueuedMessage } from '../native-chat/agent-session-journal/queued-messages/queued-message-table'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { BotDispatchPlacement } from './bot-chat-dispatches'

export type BotLaneReplaceDeferredReason = 'lane_session_busy' | 'lane_version_conflict'

export class BotLaneReplaceDeferredError extends Error {
  readonly code: BotLaneReplaceDeferredReason
  constructor(code: BotLaneReplaceDeferredReason) {
    super(code)
    this.name = 'BotLaneReplaceDeferredError'
    this.code = code
  }
}

export function isBotLaneReplaceDeferredError(
  error: unknown
): error is BotLaneReplaceDeferredError {
  return error instanceof BotLaneReplaceDeferredError
}

export function hostChatIsIdle(
  host: ReturnType<typeof getStructuredAgentSessionHost>,
  sessionId: string
): host is NonNullable<ReturnType<typeof getStructuredAgentSessionHost>> {
  if (!host) {
    return false
  }
  if (
    host.reads?.agentStarting?.(sessionId) === true ||
    host.reads?.startWindingDown?.(sessionId) === true
  ) {
    return false
  }
  return typeof host.publishedWork === 'function' ? chatIsIdle(host, sessionId) : true
}

export function isBotLaneSessionCurrentlyIdle(sessionId: string): boolean {
  return hostChatIsIdle(getStructuredAgentSessionHost(), sessionId)
}

export async function verifyBotLaneSafeToReplace(
  runtime: OrcaRuntimeService,
  bot: Pick<Bot, 'id'>,
  lane: BotLane,
  laneState: BotLaneStore,
  sessionId: string
): Promise<boolean> {
  const host = getStructuredAgentSessionHost()
  if (!hostChatIsIdle(host, sessionId)) {
    return false
  }
  if (typeof host.currentWork === 'function') {
    try {
      const liveWork = await host.currentWork(sessionId)
      if (liveWork.working() || liveWork.hasActionablePrompt()) {
        return false
      }
    } catch {
      return false
    }
  }
  if (typeof host.conversation === 'function') {
    try {
      const queued = await (await host.conversation(sessionId)).journal.queuedMessages.list()
      if (queued.some((card) => card !== null && isUnsettledQueuedMessage(card))) {
        return false
      }
    } catch {
      return false
    }
  }
  try {
    const roots = new Set(
      laneState.memberships.filter((m) => m.laneId === lane.id).map((m) => m.chatId)
    )
    const rootOf = (id: string) => runtime.botItems?.chatRootOf?.(id) ?? id
    roots.add(rootOf(sessionId))
    if (lane.currentChatId) {
      roots.add(rootOf(lane.currentChatId))
    }
    const itemStore = runtime.botItems?.openedStore?.() ?? runtime.botItems?.store?.()
    if (itemStore) {
      const [laneActive, chatActive] = await Promise.all([
        itemStore.list({
          botId: bot.id,
          laneId: lane.id,
          statuses: ['needs_you', 'working'],
          limit: 1
        }),
        itemStore.list({
          botId: bot.id,
          chatIds: [...roots],
          statuses: ['needs_you', 'working'],
          limit: 1
        })
      ])
      if (laneActive.items.length > 0 || chatActive.items.length > 0) {
        return false
      }
    }
    const orchDb = runtime.getOrchestrationDb?.()
    if (orchDb) {
      const workers = new BotDispatchPlacement(
        (id) => (roots.has(rootOf(id)) ? rootOf(id) : null),
        () => null,
        { orcaSessionIds: [...roots], paneKeys: [] }
      )
        .walk(orchDb)
        .dispatches()
      if (workers.some((worker) => !worker.settled)) {
        return false
      }
    }
  } catch {
    return false
  }
  return true
}
