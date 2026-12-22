import type { JournalConnectorReplyRow } from './journal-connector-reply'

type ConnectorReplyDmHomeRow = Pick<
  JournalConnectorReplyRow,
  'account' | 'deliveryId' | 'conversation' | 'routeKind'
>

const replyRowKey = (account: string, deliveryId: string): string => `${account}\0${deliveryId}`

const DM_HOME_SUFFIX = ':dm'

/** The chat prefix of a `<app>:<chat>:dm` home id, or null for any other shape (a provider without
 *  the suffix must not degrade to matching the app prefix). */
function dmChatPrefixOf(externalId: string): string | null {
  if (!externalId.endsWith(DM_HOME_SUFFIX)) {
    return null
  }
  const prefix = externalId.slice(0, -DM_HOME_SUFFIX.length)
  return prefix ? prefix : null
}

/** The DM home rows a thread row in the same turn replaces: one account, source and DM chat, with
 *  the `default_dm` home covered by a `thread` conversation. Their answer goes to the thread only. */
export function threadAnsweredDmHomeKeys(rows: readonly ConnectorReplyDmHomeRow[]): Set<string> {
  const homes = new Set<string>()
  const threads = rows.filter((row) => row.routeKind === 'thread')
  if (threads.length === 0) {
    return homes
  }
  for (const row of rows) {
    if (row.routeKind !== 'default_dm') {
      continue
    }
    const prefix = dmChatPrefixOf(row.conversation.externalId)
    if (
      prefix !== null &&
      threads.some(
        (thread) =>
          thread.account === row.account &&
          thread.conversation.source === row.conversation.source &&
          thread.conversation.externalId.startsWith(`${prefix}:`)
      )
    ) {
      homes.add(replyRowKey(row.account, row.deliveryId))
    }
  }
  return homes
}

/** threadAnsweredDmHomeKeys for rows of a chat, grouped by the turn each row belongs to. */
export function threadAnsweredDmHomeMatcher<T extends ConnectorReplyDmHomeRow>(
  rows: readonly T[],
  turnKeyOf?: (row: T) => string | null
): (row: Pick<JournalConnectorReplyRow, 'account' | 'deliveryId'>) => boolean {
  const keys = new Set<string>()
  if (turnKeyOf) {
    const byTurn = new Map<string, T[]>()
    for (const row of rows) {
      const key = turnKeyOf(row)
      if (key !== null) {
        byTurn.set(key, [...(byTurn.get(key) ?? []), row])
      }
    }
    for (const turnRows of byTurn.values()) {
      for (const key of threadAnsweredDmHomeKeys(turnRows)) {
        keys.add(key)
      }
    }
  } else {
    for (const key of threadAnsweredDmHomeKeys(rows)) {
      keys.add(key)
    }
  }
  return (row) => keys.has(replyRowKey(row.account, row.deliveryId))
}

type RecoveryReplyRow = ConnectorReplyDmHomeRow &
  Pick<JournalConnectorReplyRow, 'messageId' | 'cut' | 'claimMessageId'>

type RecoveryTurnLookup<T extends RecoveryReplyRow> = {
  submissionOf: (row: T) => { answeredInTurn?: { turnItemId: string } | null } | undefined
  turnOpenedBy: (messageId: string) => { row: { itemId: string } } | undefined
  cutTurnItemId: (cutTurnId: string) => string | undefined
}

/** threadAnsweredDmHomeMatcher over recovery rows, every evidence form resolved to the turn's journal
 *  item key (never the provider's raw turn id) so opener, steer, claim and cut rows group together. */
export function recoveryThreadAnsweredDmHomeMatcher<T extends RecoveryReplyRow>(
  rows: readonly T[],
  view: RecoveryTurnLookup<T>
): (row: Pick<JournalConnectorReplyRow, 'account' | 'deliveryId'>) => boolean {
  return threadAnsweredDmHomeMatcher(rows, (row) => {
    if (row.claimMessageId !== undefined) {
      return view.turnOpenedBy(row.claimMessageId)?.row.itemId ?? `claim:${row.claimMessageId}`
    }
    const answered = view.submissionOf(row)?.answeredInTurn?.turnItemId
    if (answered) {
      return answered
    }
    const opened = view.turnOpenedBy(row.messageId)?.row.itemId
    if (opened) {
      return opened
    }
    if (row.cut) {
      return view.cutTurnItemId(row.cut.turnId) ?? `cut:${row.cut.turnId}`
    }
    return null
  })
}
