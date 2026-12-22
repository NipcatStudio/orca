import type { ExternalConversationLink } from '../../shared/connectors/external-conversation-link'
import { isAsyncQuestionPrompt } from './external-conversation-async-questions'
import { liveLinkAgent } from './external-conversation-chat'
import type { ChatTurns } from './external-conversation-chat-turns'
import type {
  ConversationEvent,
  ConversationEventsDeps,
  ConversationSnapshot
} from './external-conversation-events'
import { allLinks } from './external-conversation-links'
import type { setPromptPublication } from './external-conversation-prompt-publication'
import type { ShownPrompts } from './external-conversation-snapshot-prompts'
import { conversationPane } from './external-conversation-types'

type PublishPrompt = (
  target: Parameters<typeof setPromptPublication>[0],
  link: ExternalConversationLink,
  promptId: string,
  withCursor: boolean
) => void

/** The watch's snapshot of linked chats, built once when its first listener joins. */
export function conversationSnapshot(
  deps: Pick<
    ConversationEventsDeps,
    'store' | 'readHookRow' | 'promptStanding' | 'agentOf' | 'willAskAgain'
  >,
  chats: ChatTurns,
  shown: ShownPrompts,
  publishPrompt: PublishPrompt,
  answersOf: (link: ExternalConversationLink) => Pick<ConversationEvent, 'answers'>
): ConversationSnapshot {
  return {
    kind: 'snapshot',
    conversations: [...allLinks(deps.store)].map((linked) => {
      const { workspace, link } = linked
      const row = deps.readHookRow(link.paneKey)
      // First, as showing a prompt can adopt the turn that raised it.
      const live = chats.shownPrompt(linked, false)
      const hears = chats.hears(link)
      // A prompt the cloud shows stays shown while the chat's journal still holds it.
      const restated = live
        ? null
        : shown.restate(link, (promptId, cursor) => deps.promptStanding(link, promptId, cursor))
      const prompt = live ?? restated?.prompt ?? null
      const agent = liveLinkAgent(deps.agentOf, link)
      const entry: ConversationSnapshot['conversations'][number] = {
        ...conversationPane(link, workspace.worktreeId),
        agent,
        working: hears && chats.dates.leadWorking(link.paneKey, row),
        prompt,
        turnId: hears ? chats.adopt(link.paneKey) : null,
        ...(hears ? answersOf(link) : {}),
        activeAt: Math.max(link.createdAt, row?.receivedAt ?? 0),
        ...chats.workers.snapshotOf(link.paneKey),
        trace: {
          sessionId: link.sessionId,
          promptId: live?.promptId ?? restated?.promptId ?? null,
          heard: chats.heardBy(link),
          prompt: live ? 'live' : restated?.prompt ? 'restated' : 'none',
          ...(prompt && !isAsyncQuestionPrompt(prompt) && deps.willAskAgain?.(link, prompt.promptId)
            ? { waitsForAgent: true as const }
            : {}),
          ...(restated ? { standing: restated.standing } : {})
        }
      }
      if (prompt) {
        publishPrompt(entry, link, prompt.promptId, live !== null)
      }
      return entry
    })
  }
}
