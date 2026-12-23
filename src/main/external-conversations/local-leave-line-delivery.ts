import type { ConnectorReplyJournal } from '../connector-cloud/connector-reply-outbox'

type ConversationKey = { source: string; externalId: string }
type LeaveLineLink = { source: string; externalId: string; sessionId: string }
type LeaveLineJournal = ConnectorReplyJournal & {
  unsentAnswer?: (sessionId: string, link: ConversationKey, turnId: number) => Promise<boolean>
}
type LocalLeaveAdapter = {
  sendReply: (args: {
    conversation: ConversationKey
    replyId: string
    turnId: number
    text: string
    turnFor: 'none'
  }) => Promise<{ ok: boolean; permanent?: boolean }>
}

export function createLocalLeaveLineJournalDeps(
  deps: {
    localReplyAccount: (link: LeaveLineLink) => string | null
    enqueueLocalPostRow: (
      journal: ConnectorReplyJournal | null | undefined,
      input: {
        account: string
        postId: string
        conversation: ConversationKey
        sessionId: string
        text: string
        leaveLine?: true
      }
    ) => Promise<boolean>
  },
  ensureHost: (() => Promise<unknown>) | undefined,
  getJournal: () => LeaveLineJournal | null,
  wake: () => void,
  replyIdOf: (link: Pick<LeaveLineLink, 'source' | 'externalId'>, turnId: number) => string
) {
  const ready = async () => (await Promise.resolve(ensureHost?.()), getJournal())
  return {
    localReply: async (link: LeaveLineLink, turnId: number, text: string) => {
      const account = deps.localReplyAccount(link)
      if (!account) {
        return false
      }
      const saved = await deps.enqueueLocalPostRow(await ready(), {
        account,
        postId: replyIdOf(link, turnId),
        conversation: { source: link.source, externalId: link.externalId },
        sessionId: link.sessionId,
        text,
        leaveLine: true
      })
      if (saved) {
        wake()
      }
      return saved
    },
    answerPending: async (link: LeaveLineLink, turnId: number) =>
      (await (await ready())?.unsentAnswer?.(link.sessionId, link, turnId)) === true
  }
}

export async function deliverLocalLeaveLine(input: {
  adapter: LocalLeaveAdapter | null
  localReply?: (link: LeaveLineLink, turnId: number, text: string) => Promise<boolean>
  link: LeaveLineLink
  replyId: string
  turnId: number
  text: string
}): Promise<'settled' | 'retry' | 'drop'> {
  if (input.adapter) {
    const conversation = { source: input.link.source, externalId: input.link.externalId }
    const sent = await input.adapter
      .sendReply({
        conversation,
        replyId: input.replyId,
        turnId: input.turnId,
        text: input.text,
        turnFor: 'none'
      })
      .catch(() => null)
    return sent?.ok || (sent !== null && !sent.ok && sent.permanent) ? 'settled' : 'retry'
  }
  if (!input.localReply) {
    return 'drop'
  }
  return (await input.localReply(input.link, input.turnId, input.text).catch(() => false))
    ? 'settled'
    : 'retry'
}
