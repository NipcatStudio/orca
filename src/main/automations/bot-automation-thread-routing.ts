import type { AutomationBotResultsTo } from '#shared/automations/automation-definition'
import type { AutomationRun } from '#shared/automations/history/automation-run'
import { opaqueSlackPlaceFromEvent } from '#shared/connectors/slack-place'
import { LINEAR_ISSUE_KEY_PATTERN } from '#shared/connector-bot-linear-contract'
import type { LinkableChat } from '../external-conversations/external-conversation-chat-delivery'
import type { ConversationKey } from '../external-conversations/external-conversation-types'

/** Links a run's chat to the cloud conversation its event came in; false when it couldn't. */
export type BotRunThreads = {
  adopt(conversation: ConversationKey, chat: LinkableChat, text: string): boolean
  ownerChat?(conversation: ConversationKey): Promise<LinkableChat | 'gone' | null>
  release?(conversation: ConversationKey): void
}

export type ThreadRoute =
  | { kind: 'owner'; conversation: ConversationKey; chat: LinkableChat }
  | { kind: 'take' }
  | { kind: 'post'; conversation: ConversationKey }

export async function resolveBotAutomationThreadRoute(
  threads: BotRunThreads | undefined,
  run: Pick<AutomationRun, 'event' | 'trigger'>,
  runsIn: 'new' | 'chat'
): Promise<ThreadRoute> {
  const { event } = run
  if (run.trigger !== 'event' || !event?.conversation) {
    return { kind: 'take' }
  }
  if (runsIn === 'chat') {
    return { kind: 'post', conversation: event.conversation }
  }
  const owner = event.threadOwner && (await threads?.ownerChat?.(event.threadOwner.conversation))
  if (!event.threadOwner || !owner) {
    return { kind: 'take' }
  }
  if (owner === 'gone') {
    threads?.release?.(event.threadOwner.conversation)
    return { kind: 'take' }
  }
  return { kind: 'owner', conversation: event.threadOwner.conversation, chat: owner }
}

export function resolveBotAutomationThreadResults(
  threads: BotRunThreads | undefined,
  run: Pick<AutomationRun, 'event' | 'trigger'>,
  chat: LinkableChat,
  title: string
): AutomationBotResultsTo {
  const { event } = run
  if (run.trigger === 'manual') {
    return 'none'
  }
  if (event?.source === 'linear' && event.subject && LINEAR_ISSUE_KEY_PATTERN.test(event.subject)) {
    return { linearIssue: event.subject }
  }
  const slackPlace = opaqueSlackPlaceFromEvent(event)
  const targetChat: LinkableChat = {
    ...chat,
    ...(event?.account !== undefined ? { account: event.account } : {}),
    ...(slackPlace ? { slackPlace } : {})
  }
  return event?.conversation && threads?.adopt(event.conversation, targetChat, title)
    ? 'thread'
    : 'none'
}
