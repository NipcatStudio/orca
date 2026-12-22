import type Database from '../../../sqlite/sync-database'
import type { AgentJournalCursor } from '#shared/agent-session/journal/agent-session-journal-identity'
import type { AgentJournalRenderItem } from '#shared/agent-session/journal/agent-session-journal-types'
import { latestStructuredAgentSessionPrompt } from '#shared/agent-session/requests/structured-agent-session-latest-request'
import { antigravityUserDisplayText } from '#shared/agent-session/view/messages/antigravity-orca-context-prefix'
import {
  readAgentJournalTurn,
  readAgentJournalTurnOutcome
} from '#shared/agent-session/lifecycle/records/agent-session-turn-record'
import { agentJournalSubmissionKey } from '#shared/agent-session/journal/agent-session-journal-item-key'
import { journalDomainContextHead } from '../continuation/journal-sql-continuation-context'
import { isStructuredAgentSessionCommandTurn } from '#shared/agent-session/requests/structured-agent-session-command-entry'
import {
  journalVisibleItem,
  newestJournalDomainTurnOrClear
} from '../history/journal-sql-item-reads'
import { JournalSqlScope } from '../chat-reads/journal-sql-scope'
import { isJournalSqlSkippedWakeTurn, journalSqlReportCheck } from '../status/journal-sql-wake-turn'
import type {
  JournalExecutionOutputProbe,
  JournalOutgrownChild,
  JournalOutgrownChildRead,
  JournalRestartProgress
} from './journal-lifecycle-reads'
import { readJournalStoredItem } from '../items/journal-stored-output-rows'
import { hasJournalTextTailTable, journalTextHash } from '../text-tail/journal-text-tail'
import { CONNECTOR_TURN_PROGRESS_LIMITS } from '#shared/connectors/connector-turn-progress-contract'

export type JournalSqlLifecycleRead =
  | { kind: 'latest-prompt' }
  | { kind: 'latest-running-message-text'; role: 'reasoning' | 'assistant'; maxChars: number }
  | { kind: 'restart-progress'; cursor: AgentJournalCursor }
  | { kind: 'outgrown-child'; input: JournalOutgrownChildRead }
  | { kind: 'execution-output-matches'; probe: JournalExecutionOutputProbe }

export type JournalSqlLifecycleReadResult =
  | { kind: 'latest-prompt'; prompt: string }
  | { kind: 'latest-running-message-text'; text: string }
  | { kind: 'restart-progress'; progress: JournalRestartProgress }
  | { kind: 'outgrown-child'; child: JournalOutgrownChild }
  | { kind: 'execution-output-matches'; matchedIndices: readonly number[] }

export const MAX_REASONING_SCAN_CHARS = CONNECTOR_TURN_PROGRESS_LIMITS.maxReasoningScanChars

/** The newest running message's full text only when its SQL length fits maxChars; else fail-closed. */
function latestRunningMessageText(
  db: Database.Database,
  prefix: readonly [string, string],
  operation: Extract<JournalSqlLifecycleRead, { kind: 'latest-running-message-text' }>
): string {
  const maxChars = Math.min(MAX_REASONING_SCAN_CHARS, Math.max(0, Math.floor(operation.maxChars)))
  if (!Number.isFinite(maxChars) || maxChars === 0) {
    return ''
  }
  // UTF-8 bytes bound UTF-16 units, and BLOB searches see past embedded NULs.
  const meta = db
    .prepare(`SELECT item_id, revision, folded_revision, octet_length(folded) AS bytes,
      instr(CAST(folded AS BLOB), X'00') AS nul
      FROM (SELECT item_id, revision, json_extract(payload_json,'$.revision') AS folded_revision,
        json_extract(payload_json,'$.body.blocks[0].text') AS folded,
        json_array_length(payload_json,'$.body.blocks') AS blocks,
        json_extract(payload_json,'$.body.blocks[0].type') AS block_type
        FROM journal_items INDEXED BY journal_items_unsettled
        WHERE session_id=? AND epoch=? AND hidden=0
          AND (lifecycle_state IN ('running','pending') OR live_work=1)
          AND lifecycle_state='running' AND kind='message' AND message_role=?
        ORDER BY ordinal DESC LIMIT 1)
      WHERE blocks=1 AND block_type='text' AND typeof(folded)='text'`)
    .get(...prefix, operation.role)
  if (!meta || meta.nul !== 0 || Number(meta.bytes) > maxChars) {
    return ''
  }
  const key = [...prefix, String(meta.item_id)] as const
  const revision = meta.folded_revision
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
    return ''
  }
  const count = Number(meta.revision) - revision
  if (!Number.isSafeInteger(count) || count < 0) {
    return ''
  }
  if (hasJournalTextTailTable(db)) {
    const tail = db
      .prepare(`SELECT count(*) AS parts, COALESCE(sum(octet_length(text)),0) AS bytes,
        COALESCE(max(instr(CAST(text AS BLOB), X'00')),0) AS nul
        FROM journal_text_tail WHERE session_id=? AND epoch=? AND item_id=?`)
      .get(...key)
    if (
      !tail ||
      tail.parts !== count ||
      tail.nul !== 0 ||
      Number(meta.bytes) + Number(tail.bytes) > maxChars
    ) {
      return ''
    }
  } else if (count !== 0) {
    return ''
  }
  const stored = db
    .prepare(`SELECT json_extract(payload_json,'$.body.blocks[0].text') AS text
      FROM journal_items WHERE session_id=? AND epoch=? AND item_id=?`)
    .get(...key)
  if (typeof stored?.text !== 'string' || Buffer.byteLength(stored.text) !== meta.bytes) {
    return ''
  }
  let text = stored.text
  if (count > 0) {
    const parts = db
      .prepare(`SELECT seq,text,folded_chars,saved_chars,
          CASE WHEN seq=? THEN saved_hash END AS saved_hash FROM journal_text_tail
        WHERE session_id=? AND epoch=? AND item_id=? ORDER BY seq`)
      .iterate(revision + count, ...key)
    let seq = revision
    for (const part of parts) {
      if (
        part.seq !== ++seq ||
        part.folded_chars !== stored.text.length ||
        typeof part.text !== 'string'
      ) {
        return ''
      }
      text += part.text
      if (part.saved_chars !== text.length) {
        return ''
      }
      if (seq === meta.revision && part.saved_hash !== journalTextHash(text)) {
        return ''
      }
    }
    if (seq !== meta.revision) {
      return ''
    }
  }
  return text.length <= maxChars ? text : ''
}

/** Runs synchronously in the caller's existing reader snapshot. */
export function readJournalDomainLifecycle(
  db: Database.Database,
  target: { sessionId: string; epoch: string },
  operation: JournalSqlLifecycleRead
): JournalSqlLifecycleReadResult {
  const prefix = [target.sessionId, target.epoch] as const
  if (operation.kind === 'latest-prompt') {
    const stmt = db.prepare(`SELECT payload_json FROM journal_items
      WHERE session_id=? AND epoch=? AND hidden=0 AND prompt=1
      ORDER BY sequence DESC,sequence_index DESC,ordinal DESC`)
    for (const row of stmt.iterate(...prefix)) {
      const item = readJournalStoredItem(db, prefix, row.payload_json)
      if (antigravityUserDisplayText(item) !== null) {
        return { kind: 'latest-prompt', prompt: latestStructuredAgentSessionPrompt([item]) }
      }
    }
    return { kind: 'latest-prompt', prompt: '' }
  }
  if (operation.kind === 'latest-running-message-text') {
    return {
      kind: 'latest-running-message-text',
      text: latestRunningMessageText(db, prefix, operation)
    }
  }
  if (operation.kind === 'restart-progress') {
    return {
      kind: 'restart-progress',
      progress: {
        epoch: journalDomainContextHead(db, target).epoch,
        acceptedInputs: db
          .prepare(`SELECT payload_json FROM journal_submission_attempts
        WHERE session_id=? AND epoch=? AND current=1 AND accepted_sequence>?
        ORDER BY accepted_sequence,ordinal`)
          .all(...prefix, operation.cursor.sequence)
          .map((row) => JSON.parse(String(row.payload_json)))
      }
    }
  }
  if (operation.kind === 'execution-output-matches') {
    const { afterSequence: floor, scopedTurns, unscopedSpans } = operation.probe
    const kinds = "('tool-call','diff','approval','question')"
    const matched = new Set<number>()
    if (scopedTurns.length) {
      const stmt = db.prepare(`SELECT 1 FROM journal_items INDEXED BY journal_items_stop_turn
        WHERE session_id=? AND epoch=? AND hidden=0 AND turn_item_id=? AND turn_item_id IS NOT NULL
          AND sequence>? AND kind IN ${kinds} LIMIT 1`)
      for (const t of scopedTurns) {
        if (!matched.has(t.index) && stmt.get(...prefix, t.turnItemId, floor)) {
          matched.add(t.index)
        }
      }
    }
    if (unscopedSpans.some((s) => !matched.has(s.index))) {
      const head =
        'SELECT 1 FROM journal_items INDEXED BY journal_items_root_position WHERE session_id=? AND epoch=? AND hidden=0 AND root=1 AND (sequence,sequence_index)>=(?,?)'
      const tail = `AND turn_item_id IS NULL AND kind IN ${kinds} LIMIT 1`
      const bounded = db.prepare(`${head} AND (sequence,sequence_index)<(?,?) ${tail}`)
      const unbounded = db.prepare(`${head} ${tail}`)
      for (const s of unscopedSpans) {
        if (matched.has(s.index)) {
          continue
        }
        const loSeq = Math.max(s.startSequence, floor + 1)
        const loIdx = s.startSequence > floor ? s.startSequenceIndex : -2_147_483_648
        const endIdx = s.endSequenceIndex ?? 0
        if (
          s.endSequence !== undefined
            ? (loSeq < s.endSequence || (loSeq === s.endSequence && loIdx < endIdx)) &&
              bounded.get(...prefix, loSeq, loIdx, s.endSequence, endIdx)
            : unbounded.get(...prefix, loSeq, loIdx)
        ) {
          matched.add(s.index)
        }
      }
    }
    return { kind: 'execution-output-matches', matchedIndices: [...matched] }
  }
  const { fence, launchFence = fence, nextClientMessageId } = operation.input
  const signedOut = Boolean(
    db
      .prepare(`SELECT 1 FROM journal_submission_attempts
      WHERE session_id=? AND epoch=? AND current=1 AND signed_out=1
        AND dispatch_fence BETWEEN ? AND ? LIMIT 1`)
      .get(...prefix, launchFence, fence) ||
    db
      .prepare(`SELECT 1 FROM journal_items
      WHERE session_id=? AND epoch=? AND hidden=0 AND root=1 AND signed_out=1
        AND COALESCE(execution_owner,owner_fence) BETWEEN ? AND ? LIMIT 1`)
      .get(...prefix, launchFence, fence)
  )
  const newestTurnItem = newestJournalDomainTurnOrClear(db, prefix)
  const newestTurn = readAgentJournalTurn(newestTurnItem?.body)
  const skipReports = journalSqlReportCheck(new JournalSqlScope(db, ...prefix))
  const skipForLimit = (item: AgentJournalRenderItem) =>
    isJournalSqlSkippedWakeTurn({ db, prefix }, item, skipReports) ||
    isStructuredAgentSessionCommandTurn(
      readAgentJournalTurn(item.body),
      (id) => journalVisibleItem(db, prefix, id)?.body
    )
  const limitedTurnItem =
    newestTurnItem && skipForLimit(newestTurnItem)
      ? newestJournalDomainTurnOrClear(db, prefix, skipForLimit)
      : newestTurnItem
  // A live process that hit a usage limit keeps its in-memory login; replacing it on the next
  // send lets it pick up a fresh external login (e.g. `agy` in a terminal).
  const limit =
    limitedTurnItem &&
    readAgentJournalTurnOutcome(readAgentJournalTurn(limitedTurnItem.body)) === 'failure' &&
    db
      .prepare(`SELECT json_extract(payload_json,'$.body.failure.usageLimit.resetsAt') AS resets_at
        FROM journal_items INDEXED BY journal_items_stop_turn
        WHERE session_id=? AND epoch=? AND hidden=0 AND root=1 AND kind='status' AND turn_item_id=?
          AND COALESCE(execution_owner,owner_fence) BETWEEN ? AND ?
          AND json_extract(payload_json,'$.body.failure.kind')='usageLimitReached'
        LIMIT 1`)
      .get(...prefix, limitedTurnItem.itemId, launchFence, fence)
  const next =
    nextClientMessageId === undefined
      ? undefined
      : db
          .prepare(`SELECT payload_json
    FROM journal_items WHERE session_id=? AND epoch=? AND item_id=? AND hidden=0`)
          .get(...prefix, agentJournalSubmissionKey(nextClientMessageId))
  const nextItem: AgentJournalRenderItem | null = next
    ? readJournalStoredItem(db, prefix, next.payload_json)
    : null
  const body = nextItem?.body
  return {
    kind: 'outgrown-child',
    child: {
      signedOut,
      ...(limit &&
        limitedTurnItem && {
          limitedTurn: {
            turnItemId: limitedTurnItem.itemId,
            ...(typeof limit.resets_at === 'number' && { resetsAt: limit.resets_at })
          }
        }),
      newestTurnCompletedAt: newestTurn?.completedAt,
      nextMessage: body?.kind === 'message' ? body : null
    }
  }
}
