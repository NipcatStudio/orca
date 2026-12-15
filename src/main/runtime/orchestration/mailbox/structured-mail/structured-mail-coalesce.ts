import { BOT_ITEM_MAIL_SENDER } from '../../../../../shared/bots/bot-item-mail-sender'
import type { MessageRow } from '../../db/orchestration-records'
import type { OrchestrationDb } from '../../db/orchestration-db'

/** Debounce window for non-urgent mail to an idle chat, so bursts land in one turn. */
export const STRUCTURED_MAIL_COALESCE_MS = 2_500
/** Hard anti-starvation ceiling from the first queued message in a burst. */
export const STRUCTURED_MAIL_COALESCE_MAX_WAIT_MS = 5_000

const NEEDS_YOU_ANSWER_PHRASE = 'answered your question, and the item is In progress again'
const NEEDS_YOU_REPLY_PHRASE = 'replied on the item, so it moved to In progress'

export type CoalesceFields = Pick<
  MessageRow,
  'type' | 'priority' | 'thread_id' | 'reply_to' | 'from_handle'
> &
  Partial<Pick<MessageRow, 'payload' | 'body'>>

function parseObjectPayload(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: narrowed to non-null non-array object above.
        (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function isUrgentItemMail(message: CoalesceFields): boolean {
  const payload = parseObjectPayload(message.payload)
  if (
    payload?.needsYouReply === true ||
    typeof payload?.askedInConversation === 'string' ||
    payload?.laneHandoff != null
  ) {
    return true
  }
  const body = message.body ?? ''
  return body.includes(NEEDS_YOU_ANSWER_PHRASE) || body.includes(NEEDS_YOU_REPLY_PHRASE)
}

export function isFyi(message: CoalesceFields): boolean {
  return (
    message.type === 'status' &&
    message.priority === 'normal' &&
    !message.thread_id &&
    !message.reply_to &&
    !message.from_handle.startsWith('orca:')
  )
}

/** True for non-urgent mail (`status`, non-urgent `orca:items`, and settled `worker_done`) that can
 *  coalesce briefly when targeting an idle coordinator/bot session. Questions, escalations, handoffs,
 *  threaded replies, and owner `Needs you` answers always take the 0ms fast lane. */
export function isCoalescibleMail(message: CoalesceFields): boolean {
  if (message.thread_id || message.reply_to) {
    return false
  }
  if (message.type === 'worker_done') {
    return parseObjectPayload(message.payload)?._orcaLifecycleRejection == null
  }
  if (message.type !== 'status' || message.priority !== 'normal') {
    return false
  }
  if (!message.from_handle.startsWith('orca:')) {
    return true
  }
  return message.from_handle === BOT_ITEM_MAIL_SENDER && !isUrgentItemMail(message)
}

export function coalescesBeforeIdleStart(
  mailboxHandle: string,
  batch: readonly CoalesceFields[]
): boolean {
  return !mailboxHandle.startsWith('dispatch:') && batch.every(isCoalescibleMail)
}

const COALESCIBLE_SQL = `(
  thread_id IS NULL AND reply_to IS NULL AND (
    (type = 'worker_done' AND NOT (
      json_valid(payload) AND json_extract(payload, '$._orcaLifecycleRejection') IS NOT NULL
    ))
    OR (
      type = 'status' AND priority = 'normal' AND (
        from_handle NOT LIKE 'orca:%'
        OR (
          from_handle = '${BOT_ITEM_MAIL_SENDER}'
          AND NOT (
            json_valid(payload) AND (
              json_extract(payload, '$.needsYouReply') = 1
              OR json_extract(payload, '$.askedInConversation') IS NOT NULL
              OR json_extract(payload, '$.laneHandoff') IS NOT NULL
            )
          )
          AND instr(COALESCE(body, ''), '${NEEDS_YOU_ANSWER_PHRASE}') = 0
          AND instr(COALESCE(body, ''), '${NEEDS_YOU_REPLY_PHRASE}') = 0
        )
      )
    )
  )
)`

function scanUnread(
  db: OrchestrationDb,
  mailboxHandle: string,
  after: number
): { action: boolean; through: number } {
  const row = db.db
    .prepare(
      `SELECT MAX(sequence) AS through,
              MAX(NOT ${COALESCIBLE_SQL}) AS action
         FROM messages
        WHERE to_handle = ? AND read = 0 AND sequence > ? AND delivered_at IS NULL`
    )
    .get(mailboxHandle, after)
  return {
    action: Number(row?.action ?? 0) === 1,
    through: Math.max(after, Number(row?.through ?? after))
  }
}

type BurstEntry = {
  fired: boolean
  through: number
  deadline: number
  timer: ReturnType<typeof setTimeout>
}

export class StructuredMailBurstWait {
  private readonly waiting = new Map<string, BurstEntry>()

  constructor(
    private readonly deps: {
      idle: (sessionId: string) => Promise<boolean>
      redrive: (mailboxHandle: string) => void
      now?: () => number
    }
  ) {}

  private clock(): number {
    return (this.deps.now ?? Date.now)()
  }

  private armTimer(mailboxHandle: string, entry: BurstEntry, delayMs: number): void {
    clearTimeout(entry.timer)
    entry.timer = setTimeout(
      () => {
        entry.fired = true
        this.deps.redrive(mailboxHandle)
      },
      Math.max(0, delayMs)
    )
    entry.timer.unref?.()
  }

  async holding(db: OrchestrationDb, mailboxHandle: string, sessionId: string): Promise<boolean> {
    const waiting = this.waiting.get(mailboxHandle)
    if (!waiting || waiting.fired) {
      return false
    }
    const scan = scanUnread(db, mailboxHandle, waiting.through)
    if (scan.action) {
      this.end(mailboxHandle)
      return false
    }
    const now = this.clock()
    const remaining = waiting.deadline - now
    if (remaining <= 0) {
      this.end(mailboxHandle)
      return false
    }
    if (scan.through > waiting.through) {
      waiting.through = scan.through
      this.armTimer(mailboxHandle, waiting, Math.min(STRUCTURED_MAIL_COALESCE_MS, remaining))
    }
    const stillIdle = (await this.deps.idle(sessionId).catch(() => false)) === true
    if (!stillIdle && this.waiting.get(mailboxHandle) === waiting) {
      this.end(mailboxHandle)
      return false
    }
    return stillIdle && this.waiting.get(mailboxHandle) === waiting
  }

  async waits(
    db: OrchestrationDb,
    mailboxHandle: string,
    sessionId: string,
    batch: readonly CoalesceFields[],
    /** The chat's state as the pass just read it, if it did. */
    idle?: boolean
  ): Promise<boolean> {
    if (this.waiting.has(mailboxHandle) || !coalescesBeforeIdleStart(mailboxHandle, batch)) {
      this.end(mailboxHandle)
      return false
    }
    if ((await this.deps.idle(sessionId).catch(() => false)) !== true) {
      return false
    }
    const scan = scanUnread(db, mailboxHandle, 0)
    if (scan.action) {
      return false
    }
    const now = this.clock()
    const entry: BurstEntry = {
      fired: false,
      through: scan.through,
      deadline: now + STRUCTURED_MAIL_COALESCE_MAX_WAIT_MS,
      timer: setTimeout(() => {
        entry.fired = true
        this.deps.redrive(mailboxHandle)
      },
      () => this.end(mailboxHandle),
      this.deps.getDb ?? (() => db)
    )
    if (!cancel) {
      return false
    }
    const entry = { fired: false, through: scan.through, cancel }
    this.waiting.set(mailboxHandle, entry)
    return true
  }

  end(mailboxHandle: string): void {
    const waiting = this.waiting.get(mailboxHandle)
    if (waiting) {
      waiting.cancel()
      this.waiting.delete(mailboxHandle)
    }
  }
}
