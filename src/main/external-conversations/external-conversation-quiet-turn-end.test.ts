import { expect, it, vi } from 'vitest'
import type { ExternalConversationLink } from '../../shared/connectors/external-conversation-link'
import type { ChatNews } from './external-conversation-chat'
import { ChatTurns } from './external-conversation-chat-turns'
import type { EndedChatTurn } from './external-conversation-ended-turn'
import type { ConversationEvent } from './external-conversation-events'
import type { ConversationReplyFill } from './external-conversation-reply-fill'

const thread = { source: 'slack' as const, externalId: 'T0TEAM:C0CHANNEL:1.0:U0BOT' }
const link: ExternalConversationLink = {
  ...thread,
  sessionId: 'chat-1',
  agent: 'claude',
  paneKey: 'pane',
  bot: { kind: 'bot-chat', botId: 'bot-1' },
  createdAt: 0
}
// The worker's "setup succeeded" mail woke the chat, not the thread's own message.
const workerMail = {
  itemId: 'mail',
  revision: 0,
  sequence: 3,
  observedAt: 3,
  body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'Setup succeeded.' }] }
} satisfies NonNullable<EndedChatTurn['opener']>

async function endTurn(
  turn: EndedChatTurn,
  fill?: ConversationReplyFill
): Promise<Extract<ConversationEvent, { kind: 'turn-ended' }>[]> {
  const events: ConversationEvent[] = []
  const chats = new ChatTurns({
    setTimer: () => ({ cancel: () => {} }),
    now: () => 10,
    workerActivities: async () => null,
    linkedFor: () => ({ link, workspace: { worktreeId: 'wt', sshHostId: null } }),
    emit: (event) => events.push(event),
    readHookRow: () => null,
    pendingPrompt: () => null,
    // The thread's delivery is still marked on the chat: its answering end was held, never told.
    chatTurnOrigin: () => 'delivery',
    chatTurnDelivered: () => true,
    chatTurnDelivery: () => undefined,
    chatTurnWaiting: () => false,
    runningTurnReported: () => false,
    workLinks: async () => [],
    promptsAudience: () => true,
    turnOpener: () => null,
    asyncQuestionOpener: () => null,
    keepAdoptedTurn: () => {},
    ...(fill ? { replyFill: () => fill } : {})
  })
  // An older host still reports the turns its quiet end merged; that count proves nothing.
  const news: ChatNews & { mergedTurnCount: number } = {
    kind: 'turn-ended',
    sessionId: link.sessionId,
    outcome: 'success',
    mergedTurnCount: 2,
    readTurn: async () => turn,
    at: 10
  }
  chats.news(news)
  await expect.poll(() => events.length).toBe(1)
  return events.filter((event) => event.kind === 'turn-ended')
}

it('ends a quiet turn with no words, whatever turns came before it', async () => {
  const quiet = { lastAssistantMessage: 'NO_REPLY', opener: workerMail, stamps: [] }
  const [legacy] = await endTurn(quiet)
  expect(legacy?.lastAssistantMessage).toBeUndefined()

  // The thread's rows were filled as quiet: the outbox tells the thread, and the end says nothing.
  const stamped = {
    ...quiet,
    turnItemId: 'turn-2',
    turnProse: 'NO_REPLY',
    stamps: [{ account: 'acct', conversation: thread, deliveryId: 'd1' }]
  }
  const [outboxed] = await endTurn(stamped, async () => ({
    covered: new Set([thread.externalId]),
    paused: false
  }))
  expect(outboxed).toMatchObject({ stateOnly: true })
  expect(outboxed?.lastAssistantMessage).toBeUndefined()

  // A turn that said something still says it.
  const [answered] = await endTurn({ ...quiet, lastAssistantMessage: 'The fix is in.' })
  expect(answered?.lastAssistantMessage).toBe('The fix is in.')
})

it('ends a turn whose marker has stray characters glued on with no words', async () => {
  const [ended] = await endTurn({
    lastAssistantMessage: 'NO_REPLYgm\n',
    opener: workerMail,
    stamps: []
  })
  expect(ended?.lastAssistantMessage).toBeUndefined()
})

it.each(['NO_REPLY The fix is in.', 'The fix is in.\n\nNO_REPLY'])(
  'delivers the words of a worker report with a stray marker (%j)',
  async (lastAssistantMessage) => {
    const [answered] = await endTurn({ lastAssistantMessage, opener: workerMail, stamps: [] })
    expect(answered?.lastAssistantMessage).toBe('The fix is in.')
  }
)

it.each([
  ['NO_REPLY力量\n', 'glued_slip'],
  [
    "NO_REPLYを進めた\nWait — caught myself before emitting! Let's output EXACTLY `NO_REPLY` with zero extra characters.NO_REPLY",
    'self_corrected_bookend'
  ],
  ['NO_REPLYを進めた\nSTOP! Output literally ONLY `NO_REPLY`.NO_REPLY\n', 'self_corrected_bookend'],
  ['NO_REPLYrestore\nOutput strictly `NO_REPLY` only!NO_REPLY\n', 'self_corrected_bookend']
] as const)(
  'suppresses dirty-tail NO_REPLY on external channels and logs sanitized diagnostics (%j)',
  async (lastAssistantMessage, matchKind) => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const [ended] = await endTurn({
        turnItemId: `turn-dirty-${matchKind}-${lastAssistantMessage.length}`,
        lastAssistantMessage,
        opener: workerMail,
        stamps: []
      })
      expect(ended?.lastAssistantMessage).toBeUndefined()
      expect(infoSpy).toHaveBeenCalledWith('[bot-quiet-result] suppressed dirty-tail NO_REPLY', {
        surface: 'external-turn-reply',
        matchKind,
        length: lastAssistantMessage.length
      })
    } finally {
      infoSpy.mockRestore()
    }
  }
)

it.each([
  'NO_REPLY: 已完成任务',
  'NO_REPLY：已处理',
  'NO_REPLY力量，另外我已经帮你把任务 157 关掉了'
])('delivers substantive replies starting with NO_REPLY intact (%j)', async (replyText) => {
  const [answered] = await endTurn({
    lastAssistantMessage: replyText,
    opener: workerMail,
    stamps: []
  })
  expect(answered?.lastAssistantMessage).toBe(replyText)
})
