import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import type {
  ConnectorFailure,
  ConnectorPrompt
} from '../../shared/connectors/connector-cloud-contract'
import type { ConnectorWorkLink } from '../../shared/connector-work-link-contract'
import type { BridgeTargetMode } from './local-bridge-protocol'

export type BridgeTicketStatus =
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'done'
  | 'failed'
  | 'cancelled'

export type BridgeMachineInfo = {
  id: string
  name: string
  hostname: string
  platform: string
}

export type BridgeTicketRecord = {
  ticketId: string
  deliveryId: string
  threadId: string
  source?: 'bridge' | 'gemini_web'
  machine?: BridgeMachineInfo
  target: BridgeTargetMode
  botId: string
  botName: string
  laneId?: string
  laneSlug?: string
  laneName?: string
  itemUid?: string
  itemNumber?: number
  itemTitle?: string
  action: string
  title: string
  sessionId?: string
  paneKey?: string
  turnId?: number | null
  status: BridgeTicketStatus
  createdAt: number
  startedAt?: number
  completedAt?: number
  activity?: string
  workersRunning?: boolean
  prompt?: ConnectorPrompt | null
  explicitReplies: string[]
  lastAssistantMessage?: string
  stopReason?: string | null
  failure?: ConnectorFailure
  links?: ConnectorWorkLink[]
  error?: string
}

const MAX_RETAINED_TICKETS = 200
const TERMINAL_STATUSES = new Set<BridgeTicketStatus>(['done', 'failed', 'cancelled'])

export function isTerminalTicketStatus(status: BridgeTicketStatus): boolean {
  return TERMINAL_STATUSES.has(status)
}

export function formatBridgeTicketResponse(ticket: BridgeTicketRecord): Record<string, unknown> {
  const combinedReply =
    ticket.explicitReplies.length > 0 && ticket.lastAssistantMessage
      ? ticket.explicitReplies.includes(ticket.lastAssistantMessage)
        ? ticket.explicitReplies.join('\n\n')
        : [...ticket.explicitReplies, ticket.lastAssistantMessage].join('\n\n')
      : ticket.explicitReplies.length > 0
        ? ticket.explicitReplies.join('\n\n')
        : (ticket.lastAssistantMessage ?? null)

  const tookMs =
    ticket.completedAt && (ticket.startedAt ?? ticket.createdAt)
      ? Math.max(0, ticket.completedAt - (ticket.startedAt ?? ticket.createdAt))
      : undefined

  const laneMeta = ticket.laneId
    ? { id: ticket.laneId, slug: ticket.laneSlug ?? null, name: ticket.laneName ?? null }
    : undefined
  const itemMeta = ticket.itemUid
    ? {
        uid: ticket.itemUid,
        number: ticket.itemNumber ?? null,
        ref: ticket.itemNumber ? `#${ticket.itemNumber}` : null,
        title: ticket.itemTitle ?? null
      }
    : undefined

  const settled = isTerminalTicketStatus(ticket.status)
  const resultPayload = settled
    ? {
        ok: ticket.status === 'done',
        status: ticket.status,
        ...(ticket.machine ? { machine: ticket.machine } : {}),
        bot: ticket.botName,
        bot_id: ticket.botId,
        ...(laneMeta ? { lane: laneMeta } : {}),
        ...(itemMeta ? { item: itemMeta } : {}),
        thread_id: ticket.threadId,
        ...(ticket.sessionId ? { session_id: ticket.sessionId } : {}),
        summary: combinedReply ?? (ticket.error ? `Failed: ${ticket.error}` : ticket.status),
        reply: combinedReply,
        ...(ticket.explicitReplies.length > 0 ? { explicit_replies: ticket.explicitReplies } : {}),
        ...(ticket.links && ticket.links.length > 0 ? { links: ticket.links } : {}),
        ...(ticket.failure ? { failure: ticket.failure } : {}),
        ...(ticket.error ? { error: ticket.error } : {}),
        ...(tookMs !== undefined ? { took_ms: tookMs } : {}),
        executedAt: new Date(ticket.completedAt ?? Date.now()).toISOString()
      }
    : undefined

  return {
    ok: settled ? ticket.status === 'done' : true,
    connector: ticket.source === 'gemini_web' ? 'orca-gemini-web' : 'orca-native',
    status: ticket.status,
    ...(ticket.machine ? { machine: ticket.machine } : {}),
    ticket_id: ticket.ticketId,
    thread_id: ticket.threadId,
    ...(ticket.sessionId ? { session_id: ticket.sessionId } : {}),
    bot: ticket.botName,
    bot_id: ticket.botId,
    ...(laneMeta ? { lane: laneMeta } : {}),
    ...(itemMeta ? { item: itemMeta } : {}),
    ...(combinedReply ? { reply: combinedReply, summary: combinedReply } : {}),
    ...(ticket.activity && !settled ? { activity: ticket.activity } : {}),
    ...(ticket.workersRunning ? { workers_running: true } : {}),
    // Why: a prompt is a union now, so only a question has words to ask; an approval names its tool
    // and anything else is answered in Orca.
    ...(ticket.prompt
      ? {
          prompt: {
            prompt_id: ticket.prompt.promptId,
            ...(ticket.prompt.kind === 'question'
              ? { question: ticket.prompt.question, options: ticket.prompt.options }
              : ticket.prompt.kind === 'approval'
                ? { question: ticket.prompt.tool, options: ticket.prompt.options }
                : { question: ticket.prompt.text ?? 'This needs Orca', options: [] })
          }
        }
      : {}),
    ...(resultPayload ? { result: resultPayload } : {}),
    ...(ticket.error ? { error: ticket.error } : {})
  }
}

export class BridgeTicketStore {
  private readonly events = new EventEmitter()
  private readonly tickets = new Map<string, BridgeTicketRecord>()
  private readonly activeTicketByThread = new Map<string, string>()
  private persistChain: Promise<void> = Promise.resolve()

  constructor(private readonly stateDir: string | null) {
    this.events.setMaxListeners(0)
  }

  async hydrate(): Promise<void> {
    if (!this.stateDir) {
      return
    }
    try {
      await mkdir(this.stateDir, { recursive: true, mode: 0o700 })
      const files = (await readdir(this.stateDir))
        .filter((file) => file.endsWith('.json'))
        .slice(-MAX_RETAINED_TICKETS)
      for (const file of files) {
        try {
          const text = await readFile(path.join(this.stateDir, file), 'utf8')
          const record = JSON.parse(text) as BridgeTicketRecord
          if (record?.ticketId && record?.threadId) {
            this.tickets.set(record.ticketId, record)
          }
        } catch {
          // Ignore malformed persisted ticket files.
        }
      }
    } catch {
      // Ignore startup directory read failures.
    }
  }

  dispose(): void {
    this.events.removeAllListeners()
  }

  get(idOrThreadId: string): BridgeTicketRecord | undefined {
    return this.tickets.get(idOrThreadId) ?? this.findLatestForThread(idOrThreadId)
  }

  findByDeliveryId(deliveryId: string): BridgeTicketRecord | undefined {
    return [...this.tickets.values()].find((entry) => entry.deliveryId === deliveryId)
  }

  setActiveForThread(threadId: string, ticketId: string): void {
    this.activeTicketByThread.set(threadId, ticketId)
  }

  clearActiveForThread(threadId: string, expectedTicketId?: string): void {
    if (!expectedTicketId || this.activeTicketByThread.get(threadId) === expectedTicketId) {
      this.activeTicketByThread.delete(threadId)
    }
  }

  findActiveForThread(threadId: string): BridgeTicketRecord | undefined {
    const activeId = this.activeTicketByThread.get(threadId)
    if (activeId) {
      const found = this.tickets.get(activeId)
      if (found && !isTerminalTicketStatus(found.status)) {
        return found
      }
    }
    return [...this.tickets.values()]
      .toReversed()
      .find((entry) => entry.threadId === threadId && !isTerminalTicketStatus(entry.status))
  }

  findLatestForThread(threadId: string): BridgeTicketRecord | undefined {
    return (
      this.findActiveForThread(threadId) ??
      [...this.tickets.values()].toReversed().find((entry) => entry.threadId === threadId)
    )
  }

  remember(ticket: BridgeTicketRecord): void {
    this.tickets.set(ticket.ticketId, ticket)
    if (this.tickets.size > MAX_RETAINED_TICKETS) {
      for (const [id, entry] of this.tickets) {
        if (isTerminalTicketStatus(entry.status)) {
          this.tickets.delete(id)
          if (this.tickets.size <= MAX_RETAINED_TICKETS) {
            break
          }
        }
      }
    }
    this.saveAndNotify(ticket)
  }

  saveAndNotify(ticket: BridgeTicketRecord): void {
    this.schedulePersist(ticket)
    this.events.emit(`ticket:${ticket.ticketId}`, ticket)
  }

  waitForSettlement(ticket: BridgeTicketRecord, waitMs: number): Promise<BridgeTicketRecord> {
    if (waitMs <= 0 || isTerminalTicketStatus(ticket.status)) {
      return Promise.resolve(ticket)
    }
    return new Promise((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        this.events.removeListener(`ticket:${ticket.ticketId}`, onUpdate)
        resolve(ticket)
      }
      const onUpdate = (updated: BridgeTicketRecord) => {
        if (isTerminalTicketStatus(updated.status)) {
          finish()
        }
      }
      const timer = setTimeout(finish, waitMs)
      this.events.on(`ticket:${ticket.ticketId}`, onUpdate)
    })
  }

  private schedulePersist(ticket: BridgeTicketRecord): void {
    const dir = this.stateDir
    if (!dir) {
      return
    }
    const payload = `${JSON.stringify(ticket, null, 2)}\n`
    const target = path.join(dir, `${ticket.ticketId}.json`)
    const temp = `${target}.${randomUUID()}.tmp`
    this.persistChain = this.persistChain
      .then(async () => {
        await writeFile(temp, payload, { mode: 0o600 })
        await rename(temp, target)
      })
      .catch(async () => {
        await unlink(temp).catch(() => undefined)
      })
  }
}
