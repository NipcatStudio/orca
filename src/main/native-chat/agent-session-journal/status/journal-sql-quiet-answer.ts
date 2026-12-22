import type { AgentJournalItemBody } from '../../../../shared/agent-session/journal/agent-session-journal-types'
import { readAgentJournalTurn } from '../../../../shared/agent-session/lifecycle/records/agent-session-turn-record'
import {
  latestStructuredAgentSessionAssistantMessage,
  type StructuredAgentSessionLatestRequest
} from '../../../../shared/agent-session/requests/structured-agent-session-latest-request'
import { isStructuredAgentSessionCommandRow } from '../../../../shared/agent-session/requests/structured-agent-session-command-entry'
import { codexBrowserCompletionTitle } from '../../../../shared/agent-session/journal/codex-browser-completion'
import { isQuietAssistantRow } from '../../../../shared/agent-session/requests/structured-agent-session-assistant-prose'
import { isBotGroupMemberSession } from '../../../../shared/bots/bot-group-session-id'
import {
  BOT_QUIET_MARKER,
  classifyQuietBotResult,
  isDirectUserJournalMessage
} from '../../../../shared/bot-quiet-dirty-tail'
import { logQuietBotDirtyTail } from '../../../bots/bot-quiet-diagnostic'
import {
  extendTaskTeardown,
  type TaskTeardownSuffix
} from '../../../../shared/agent-session/requests/turn-reply-task-teardown'
import type { JournalSqlStatusContext } from './journal-sql-status-context'
import {
  compareJournalStatusPositions,
  type JournalStatusItem,
  type JournalStatusPosition
} from './journal-status-items'

function rowHasMarkerText(row: JournalStatusItem | undefined, prose: string): boolean {
  if (prose.includes(BOT_QUIET_MARKER)) {
    return true
  }
  return (
    row?.item.body.kind === 'message' &&
    row.item.body.blocks.some(
      (block) => block.type === 'text' && block.text.includes(BOT_QUIET_MARKER)
    )
  )
}

function isDirectUserTurnForRow(
  sessionId: string | undefined,
  row: JournalStatusItem | undefined,
  prose: string,
  selects: JournalSqlStatusContext['select'],
  floor: number,
  bodyOf: (id: string) => AgentJournalItemBody | null
): boolean {
  if (
    (sessionId && isBotGroupMemberSession(sessionId)) ||
    !row ||
    !rowHasMarkerText(row, prose) ||
    classifyQuietBotResult(prose, { allowDirtyTail: false }) === 'strict'
  ) {
    return false
  }
  const scope = row.item.turnScope
  if (scope?.kind === 'turn') {
    const turn = readAgentJournalTurn(bodyOf(scope.turnItemId) ?? undefined)
    if (turn?.userItemId) {
      if (turn.userItemId === scope.turnItemId) {
        return false
      }
      const opener = bodyOf(turn.userItemId)
      if (opener) {
        return isDirectUserJournalMessage(opener)
      }
    }
  }
  const prevUser = selects({ kind: 'users', before: row.position, floor })
    [Symbol.iterator]()
    .next().value
  return prevUser ? isDirectUserJournalMessage(prevUser.item.body) : false
}

/** Completed task teardown can follow an answer without turning it into commentary. */
function markerFollowsWork(tools: Iterable<JournalStatusItem>): boolean {
  let suffix: TaskTeardownSuffix | undefined
  for (const { item } of tools) {
    suffix = item.body.kind === 'tool-call' ? extendTaskTeardown(suffix, item.body) : undefined
    if (!suffix) {
      return true
    }
  }
  return suffix?.kind === 'lookup'
}

export function resolveQuietSqlAssistant(input: {
  sessionId?: string
  selects: JournalSqlStatusContext['select']
  floor: number
  commands: Pick<ReadonlySet<string>, 'has'>
  bodyOf: (id: string) => AgentJournalItemBody | null
  assistant: string
  assistantRow: JournalStatusItem | undefined
  blockingUser: JournalStatusItem | undefined
  latestRequest: StructuredAgentSessionLatestRequest | null
  latestTurnOrdinal: { itemId: string; ordinal: number } | undefined
}): { assistant: string; quietAnswer: boolean; directUserTurn: boolean } {
  const { sessionId, selects, floor, commands, bodyOf, latestRequest, latestTurnOrdinal } = input
  let { assistant, assistantRow } = input
  const keepAssistant = Boolean(assistantRow)
  // A newer outside user/mail row clears lastAssistantMessage, but must not hide a settled quiet turn.
  if (
    !assistantRow &&
    latestRequest?.kind === 'turn' &&
    latestRequest.turnState !== 'running' &&
    latestRequest.outcome === 'success' &&
    latestTurnOrdinal &&
    (input.blockingUser?.item.turnScope?.kind !== 'turn' ||
      input.blockingUser.item.turnScope.turnItemId !== latestTurnOrdinal.itemId)
  ) {
    for (const row of selects({
      kind: 'assistant-prose',
      turnItemId: latestTurnOrdinal.itemId,
      floor
    })) {
      if (
        isStructuredAgentSessionCommandRow(row.item, commands) ||
        codexBrowserCompletionTitle(row.item) !== null
      ) {
        continue
      }
      const prose = latestStructuredAgentSessionAssistantMessage([row.item], bodyOf)
      if (!prose.trim()) {
        continue
      }
      const rowDirectUser = isDirectUserTurnForRow(sessionId, row, prose, selects, floor, bodyOf)
      if (isQuietAssistantRow(row.item, prose, { allowDirtyTail: !rowDirectUser })) {
        let steeredAfter = false
        for (const user of selects({
          kind: 'users',
          after: row.position,
          before: input.blockingUser?.position,
          floor
        })) {
          if (
            user.item.turnScope?.kind === 'turn' &&
            user.item.turnScope.turnItemId === latestTurnOrdinal.itemId
          ) {
            steeredAfter = true
            break
          }
        }
        if (!steeredAfter) {
          assistant = prose
          assistantRow = row
        }
      }
      break
    }
  }
  const directUserTurn = isDirectUserTurnForRow(
    sessionId,
    assistantRow,
    assistant,
    selects,
    floor,
    bodyOf
  )
  const quietOptions = { allowDirtyTail: !directUserTurn }
  let quietAnswer = isQuietAssistantRow(assistantRow?.item, assistant, quietOptions)
  if (!quietAnswer) {
    return { assistant, quietAnswer: false, directUserTurn }
  }
  logQuietBotDirtyTail('journal-status', assistant, {
    ...quietOptions,
    dedupeKey: assistantRow?.item.itemId
  })
  // After a bot's quiet answer, its preview is its newest answer that said something.
  assistant = ''
  let fallbackAssistant = ''
  let resolvedRow: JournalStatusItem | undefined
  let fallbackRow: JournalStatusItem | undefined
  let nextTurn: JournalStatusItem | undefined
  let nextTurnLoaded = false
  let boundaries: Iterator<JournalStatusItem> | undefined
  let boundary: JournalStatusPosition | undefined
  let nextBoundary: JournalStatusPosition | undefined
  for (const { item, position } of selects({
    kind: 'assistant-prose',
    ...(keepAssistant ? {} : { turnItemId: latestTurnOrdinal?.itemId }),
    floor
  })) {
    const prose = isStructuredAgentSessionCommandRow(item, commands)
      ? ''
      : latestStructuredAgentSessionAssistantMessage([item], bodyOf)
    if (!prose.trim() || isQuietAssistantRow(item, prose)) {
      continue
    }
    if (!fallbackAssistant) {
      fallbackAssistant = prose
      fallbackRow = { item, position }
    }
    const scope = assistantRow?.item.turnScope
    if (
      !assistantRow ||
      scope?.kind !== 'turn' ||
      item.turnScope?.kind !== 'turn' ||
      item.turnScope.turnItemId !== scope.turnItemId
    ) {
      assistant = fallbackAssistant
      break
    }
    // Execution turns run serially, even when local commands interleave with an active turn.
    if (!nextTurnLoaded) {
      nextTurn = selects({ kind: 'next-execution-turn', after: assistantRow.position })
        [Symbol.iterator]()
        .next().value
      nextTurnLoaded = true
    }
    if (boundaries === undefined) {
      const blocked = markerFollowsWork(
        selects({
          kind: 'tools',
          after: position,
          before: nextTurn?.position,
          turnItemId: scope.turnItemId
        })
      )
      if (!blocked) {
        assistant = prose
        resolvedRow = { item, position }
        quietAnswer = false
        break
      }
      boundaries = selects({
        kind: 'reply-boundaries',
        turnItemId: scope.turnItemId,
        before: assistantRow.position,
        ...(latestTurnOrdinal?.itemId === scope.turnItemId
          ? { afterOrdinal: latestTurnOrdinal.ordinal }
          : {}),
        floor
      })[Symbol.iterator]()
      boundary = boundaries.next().value?.position
      if (!boundary) {
        assistant = fallbackAssistant
        break
      }
    }
    // Both iterators descend in order: advance past boundaries after this prose to find the nearest one.
    while (boundary && compareJournalStatusPositions(boundary, position) > 0) {
      nextBoundary = boundary
      boundary = boundaries.next().value?.position
    }
    if (
      nextBoundary &&
      compareJournalStatusPositions(nextBoundary, position) > 0 &&
      !markerFollowsWork(
        selects({
          kind: 'tools',
          after: position,
          before: nextBoundary,
          turnItemId: scope.turnItemId
        })
      )
    ) {
      assistant = prose
      resolvedRow = { item, position }
      quietAnswer = false
      break
    }
    if (!boundary) {
      assistant = fallbackAssistant
      break
    }
  }
  const finalAssistant = keepAssistant ? assistant || fallbackAssistant : ''
  const finalRow = resolvedRow ?? fallbackRow
  const finalDirectUserTurn = finalAssistant
    ? isDirectUserTurnForRow(sessionId, finalRow, finalAssistant, selects, floor, bodyOf)
    : false
  return {
    assistant: finalAssistant,
    quietAnswer,
    directUserTurn: finalDirectUserTurn
  }
}
