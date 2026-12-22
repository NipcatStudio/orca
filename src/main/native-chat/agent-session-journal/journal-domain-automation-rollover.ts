import {
  contextTokensFromUsage,
  type AgentSessionContextUsage,
  type AgentSessionContextUsed
} from '../../../shared/agent-session/conversation-context/agent-session-context-usage'
import { isAdmissibleAgentSessionContextUsage } from '../../../shared/agent-session/conversation-context/agent-session-context-usage-schema'
import type { AutomationSessionContextBudget } from '../../../shared/automations/automation-context-budget-policy'
import { quietBotResultText } from '../../../shared/bot-quiet-result'
import { sliceTailAtCodeUnitLimit } from '../../../shared/text/surrogate-safe-text-slice'
import type Database from '../../sqlite/sync-database'

export type LaneJournalSafetySnapshot = {
  hasPendingPrompt: boolean
  hasQueuedMessages: boolean
  latestManualOwnerMessageAt: number | null
}

const AUTOMATION_CARRYOVER_SUMMARY_MAX_CHARS = 600
const USER_MESSAGE_PAGE_SIZE = 128
const CLOCK_SKEW_SLACK_MS = 60_000

const EMPTY_BUDGET: AutomationSessionContextBudget = {
  usedTokens: null,
  turnCount: 0,
  totalPayloadBytes: 0,
  carryoverSummary: null
}

const SQL_FLOOR =
  'SELECT COALESCE(MAX(sequence),0) AS f FROM journal_items INDEXED BY journal_items_context_clear WHERE session_id=? AND epoch=? AND hidden=0 AND context_clear=1'
const SQL_WIN =
  'SELECT sequence,ordinal,payload_json FROM journal_items INDEXED BY journal_items_context_window WHERE session_id=? AND epoch=? AND hidden=0 AND context_window=1 AND sequence>? ORDER BY sequence DESC,ordinal DESC LIMIT 4'
const SQL_TURN =
  'SELECT sequence,ordinal,payload_json FROM journal_items INDEXED BY journal_items_turn_marker WHERE session_id=? AND epoch=? AND hidden=0 AND turn_marker=1 AND context_clear=0 AND sequence>? ORDER BY sequence DESC,sequence_index DESC,ordinal DESC LIMIT 4'
const SQL_COUNT =
  "SELECT COUNT(DISTINCT turn_id) AS c FROM journal_items INDEXED BY journal_items_turn_marker WHERE session_id=? AND epoch=? AND hidden=0 AND turn_marker=1 AND context_clear=0 AND lifecycle_state IS NOT 'running' AND sequence>?"
const SQL_BYTES =
  'SELECT COALESCE(SUM(COALESCE(wire_bytes,octet_length(payload_json))),0) AS b FROM journal_items INDEXED BY journal_items_visible_position WHERE session_id=? AND epoch=? AND hidden=0 AND sequence>?'
const SQL_REPLY =
  "SELECT payload_json FROM journal_items INDEXED BY journal_items_kind WHERE session_id=? AND epoch=? AND hidden=0 AND kind='message' AND message_role='assistant' AND root=1 AND command_entry=0 AND sequence>? ORDER BY ordinal DESC LIMIT 6"

export function readSessionContextBudgetFromDb(
  db: Database.Database,
  sessionId: string
): AutomationSessionContextBudget {
  const epoch = db
    .prepare('SELECT epoch FROM journal_chat_state WHERE session_id = ?')
    .get(sessionId)?.epoch
  if (!epoch) {
    return EMPTY_BUDGET
  }
  const s: [string, string] = [sessionId, String(epoch)]
  const floor = Number(db.prepare(SQL_FLOOR).get(...s)?.f ?? 0)
  const rows = [
    ...db.prepare(SQL_WIN).all(...s, floor),
    ...db.prepare(SQL_TURN).all(...s, floor)
  ].toSorted(
    (a, b) => Number(b.sequence) - Number(a.sequence) || Number(b.ordinal) - Number(a.ordinal)
  )
  let win: number | null = null
  let used: AgentSessionContextUsed | undefined
  for (const r of rows) {
    const usage = parseStoredTurnContextUsage(r.payload_json)
    win ??= usage?.window?.tokens ?? null
    used ??= usage?.used
  }
  const usedTokens = resolveContextTokensFromUsed(used, win)
  const turnCount = Number(db.prepare(SQL_COUNT).get(...s, floor)?.c ?? 0)
  const totalPayloadBytes =
    usedTokens === null ? Number(db.prepare(SQL_BYTES).get(...s, floor)?.b ?? 0) : 0
  let carryoverSummary: string | null = null
  for (const r of db.prepare(SQL_REPLY).all(...s, floor)) {
    carryoverSummary = extractAssistantCarryoverSummary(r.payload_json)
    if (carryoverSummary) {
      break
    }
  }
  return { usedTokens, turnCount, totalPayloadBytes, carryoverSummary }
}

function isManualOwnerMessageBody(body: object): boolean {
  const kind = 'kind' in body ? body.kind : undefined
  const role = 'role' in body ? body.role : undefined
  const from = 'from' in body ? body.from : undefined
  if (kind !== 'message' || role !== 'user' || from !== undefined) {
    return false
  }
  const automationRun = 'automationRun' in body ? body.automationRun : undefined
  const memorySource = 'memorySource' in body ? body.memorySource : undefined
  if (automationRun !== undefined || memorySource !== undefined) {
    return false
  }
  const origin = 'origin' in body ? body.origin : undefined
  if (origin === undefined || origin === 'card-answer') {
    return true
  }
  if (origin === 'connector') {
    const asker = 'asker' in body ? body.asker : undefined
    return Boolean(asker && typeof asker === 'object' && 'role' in asker && asker.role === 'owner')
  }
  return false
}

export function readLaneJournalSafetyFromDb(
  db: Database.Database,
  sessionId: string,
  cutoffMs?: number
): LaneJournalSafetySnapshot {
  const epoch = db
    .prepare('SELECT epoch FROM journal_chat_state WHERE session_id = ?')
    .get(sessionId)?.epoch
  if (!epoch) {
    throw new Error('journal_epoch_missing')
  }
  const scope: [string, string] = [sessionId, String(epoch)]
  const hasPendingPrompt =
    db
      .prepare(
        `SELECT 1 FROM journal_items INDEXED BY journal_items_status_pending
          WHERE session_id = ? AND epoch = ? AND hidden = 0 AND kind IN ('approval', 'question')
            AND lifecycle_state = 'pending' LIMIT 1`
      )
      .get(...scope) !== undefined
  const hasQueuedMessages =
    db
      .prepare(
        `SELECT 1 FROM journal_queue_cards INDEXED BY journal_queue_order
          WHERE session_id = ? AND epoch = ? AND state IN ('waiting', 'returned') LIMIT 1`
      )
      .get(...scope) !== undefined

  let latestManualOwnerMessageAt: number | null = null
  let beforeOrdinal = Number.MAX_SAFE_INTEGER
  const stopBeforeMs = cutoffMs !== undefined ? cutoffMs - CLOCK_SKEW_SLACK_MS : null
  const userStmt = db.prepare(
    `SELECT ordinal, payload_json FROM journal_items INDEXED BY journal_items_user_message
      WHERE session_id = ? AND epoch = ? AND hidden = 0 AND kind = 'message' AND message_role = 'user'
        AND ordinal < ?
      ORDER BY ordinal DESC LIMIT ${USER_MESSAGE_PAGE_SIZE}`
  )
  outer: while (true) {
    const rows = userStmt.all(...scope, beforeOrdinal)
    if (rows.length === 0) {
      break
    }
    for (const row of rows) {
      beforeOrdinal = Number(row.ordinal)
      const parsed: unknown = JSON.parse(String(row.payload_json))
      if (!parsed || typeof parsed !== 'object') {
        continue
      }
      const rawObservedAt = 'observedAt' in parsed ? parsed.observedAt : null
      const observedAt =
        typeof rawObservedAt === 'number' && Number.isFinite(rawObservedAt) ? rawObservedAt : null
      const body = 'body' in parsed ? parsed.body : null
      if (
        body &&
        typeof body === 'object' &&
        isManualOwnerMessageBody(body) &&
        observedAt !== null
      ) {
        latestManualOwnerMessageAt = observedAt
        break outer
      }
      if (stopBeforeMs !== null && observedAt !== null && observedAt < stopBeforeMs) {
        break outer
      }
    }
    if (rows.length < USER_MESSAGE_PAGE_SIZE) {
      break
    }
  }
  return { hasPendingPrompt, hasQueuedMessages, latestManualOwnerMessageAt }
}

function resolveContextTokensFromUsed(
  used: AgentSessionContextUsed | undefined,
  windowTokens: number | null
): number | null {
  if (!used || used.kind === 'unknown') {
    return null
  }
  if (used.kind === 'report') {
    return used.usedTokens
  }
  return used.kind === 'estimate'
    ? contextTokensFromUsage(used.usage)
    : windowTokens && windowTokens > 0
      ? Math.round((used.percentage / 100) * windowTokens)
      : null
}

function parseStoredTurnContextUsage(payloadJson: unknown): AgentSessionContextUsage | null {
  if (typeof payloadJson !== 'string') {
    return null
  }
  const parsed: unknown = JSON.parse(payloadJson)
  const body = parsed && typeof parsed === 'object' && 'body' in parsed ? parsed.body : null
  if (!body || typeof body !== 'object') {
    return null
  }
  const direct = 'contextUsage' in body ? body.contextUsage : undefined
  if (isAdmissibleAgentSessionContextUsage(direct)) {
    return direct
  }
  const legacy =
    'turnLifecycle' in body && body.turnLifecycle && typeof body.turnLifecycle === 'object'
      ? 'contextUsage' in body.turnLifecycle
        ? body.turnLifecycle.contextUsage
        : undefined
      : undefined
  return isAdmissibleAgentSessionContextUsage(legacy) ? legacy : null
}

function extractAssistantCarryoverSummary(payloadJson: unknown): string | null {
  if (typeof payloadJson !== 'string') {
    return null
  }
  const parsed: unknown = JSON.parse(payloadJson)
  const body = parsed && typeof parsed === 'object' && 'body' in parsed ? parsed.body : null
  const blocks =
    body && typeof body === 'object' && 'blocks' in body && Array.isArray(body.blocks)
      ? body.blocks
      : []
  const raw = blocks
    .flatMap((b: unknown) =>
      b &&
      typeof b === 'object' &&
      'type' in b &&
      b.type === 'text' &&
      'text' in b &&
      typeof b.text === 'string'
        ? [b.text]
        : []
    )
    .join('\n')
  const cleaned = quietBotResultText(raw).trim()
  if (!cleaned) {
    return null
  }
  return cleaned.length <= AUTOMATION_CARRYOVER_SUMMARY_MAX_CHARS
    ? cleaned
    : `\u2026${sliceTailAtCodeUnitLimit(cleaned, AUTOMATION_CARRYOVER_SUMMARY_MAX_CHARS - 1).trimStart()}`
}
