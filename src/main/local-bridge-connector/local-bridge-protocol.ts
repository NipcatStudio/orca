import type { ConnectorAsker } from '../../shared/connectors/connector-cloud-contract'

export const DEFAULT_LOCAL_BRIDGE_SOCKET = '/tmp/orca-bridge.sock'
export const LOCAL_BRIDGE_MAX_LINE_BYTES = 1024 * 1024
export const LOCAL_BRIDGE_MAX_WAIT_MS = 25_000

export type BridgeTargetMode = 'thread' | 'home'

export type NormalizedBridgeRequest =
  | { kind: 'ping'; id?: string }
  | { kind: 'list_bots'; id?: string }
  | { kind: 'check_ticket'; id?: string; ticketId: string; waitMs: number }
  | { kind: 'cancel_ticket'; id?: string; ticketId: string }
  | {
      kind: 'answer_prompt'
      id?: string
      ticketId: string
      promptId: string
      optionId?: string
      text?: string
    }
  | {
      kind: 'send'
      id?: string
      action: string
      prompt: string
      title: string
      botSelector?: string
      threadId?: string
      target: BridgeTargetMode
      caller?: string
      waitMs: number
    }
  | { kind: 'invalid'; error: string }

const META_ARG_KEYS = new Set([
  'bot',
  'thread_id',
  'threadId',
  'target',
  'caller',
  'wait_ms',
  'waitMs',
  'prompt',
  'ticket_id',
  'ticketId',
  'prompt_id',
  'promptId',
  'option_id',
  'optionId'
])

export function clampBridgeWaitMs(value: unknown): number {
  if (value === undefined || value === null) {
    return 0
  }
  const num = Number(value)
  if (!Number.isFinite(num) || num <= 0) {
    return 0
  }
  return Math.min(LOCAL_BRIDGE_MAX_WAIT_MS, Math.trunc(num))
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/** Formats either a direct prompt or a structured `{ action, args, reason }` request into clean natural instructions for the Bot session. */
export function buildBridgePrompt(input: {
  action: string
  explicitPrompt?: string
  args: Record<string, unknown>
  reason?: string
}): { prompt: string; title: string } {
  const { action, explicitPrompt, args, reason } = input
  const taskArgs = Object.fromEntries(
    Object.entries(args).filter(([key, val]) => !META_ARG_KEYS.has(key) && val !== undefined)
  )
  const instructions =
    explicitPrompt ??
    asNonEmptyString(taskArgs.instructions) ??
    asNonEmptyString(taskArgs.message) ??
    undefined
  const cwd = asNonEmptyString(taskArgs.cwd) ?? asNonEmptyString(taskArgs.repo)
  const command = asNonEmptyString(taskArgs.command)

  const remainingEntries = Object.entries(taskArgs).filter(
    ([key]) =>
      !(instructions && (key === 'instructions' || (!command && key === 'message'))) &&
      !(cwd && (key === 'cwd' || key === 'repo')) &&
      !(command && key === 'command')
  )

  const genericAction =
    action === 'send' ||
    action === 'orca_task' ||
    action === 'delegate_action' ||
    action === 'ask_bot'

  const lines: string[] = []
  if (!genericAction) {
    lines.push(`Requested action: ${action}`)
  }
  if (reason) {
    lines.push(`Reason: ${reason}`)
  }
  if (cwd) {
    lines.push(`Working directory: ${cwd}`)
  }
  if (command) {
    lines.push(`Command:\n\`\`\`sh\n${command}\n\`\`\``)
  }
  if (instructions) {
    if (lines.length > 0) {
      lines.push('')
    }
    lines.push(instructions)
  }
  if (remainingEntries.length > 0) {
    lines.push(
      `Parameters:\n\`\`\`json\n${JSON.stringify(Object.fromEntries(remainingEntries), null, 2)}\n\`\`\``
    )
  }
  const prompt = (lines.join('\n').trim() || action).trim()
  const firstHeadline = (instructions ?? reason ?? command ?? action)
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean)
  const title = (firstHeadline || action).slice(0, 100)
  return { prompt, title }
}

export function parseBridgeRequest(rawLine: string): NormalizedBridgeRequest {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawLine)
  } catch {
    return { kind: 'invalid', error: 'invalid_json' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { kind: 'invalid', error: 'invalid_request' }
  }
  const req = parsed as Record<string, unknown>
  const args = asRecord(req.args)
  const id = asNonEmptyString(req.id)
  const waitMs = clampBridgeWaitMs(req.wait_ms ?? req.waitMs ?? args.wait_ms ?? args.waitMs)
  const explicitPrompt = asNonEmptyString(req.prompt) ?? asNonEmptyString(args.prompt)
  const action = asNonEmptyString(req.action) ?? (explicitPrompt ? 'send' : undefined)
  if (!action) {
    return { kind: 'invalid', error: 'invalid_action' }
  }

  if (action === 'ping') {
    return { kind: 'ping', id }
  }
  if (action === 'list_bots') {
    return { kind: 'list_bots', id }
  }
  if (action === 'check_ticket') {
    const ticketId =
      asNonEmptyString(req.ticket_id) ??
      asNonEmptyString(req.ticketId) ??
      asNonEmptyString(args.ticket_id) ??
      asNonEmptyString(args.ticketId)
    return ticketId
      ? { kind: 'check_ticket', id, ticketId, waitMs }
      : { kind: 'invalid', error: 'missing_ticket_id' }
  }
  if (action === 'cancel_ticket') {
    const ticketId =
      asNonEmptyString(req.ticket_id) ??
      asNonEmptyString(req.ticketId) ??
      asNonEmptyString(args.ticket_id) ??
      asNonEmptyString(args.ticketId)
    return ticketId
      ? { kind: 'cancel_ticket', id, ticketId }
      : { kind: 'invalid', error: 'missing_ticket_id' }
  }
  if (action === 'answer_prompt') {
    const ticketId =
      asNonEmptyString(req.ticket_id) ??
      asNonEmptyString(req.ticketId) ??
      asNonEmptyString(args.ticket_id) ??
      asNonEmptyString(args.ticketId)
    const promptId =
      asNonEmptyString(req.prompt_id) ??
      asNonEmptyString(req.promptId) ??
      asNonEmptyString(args.prompt_id) ??
      asNonEmptyString(args.promptId)
    const optionId =
      asNonEmptyString(req.option_id) ??
      asNonEmptyString(req.optionId) ??
      asNonEmptyString(args.option_id) ??
      asNonEmptyString(args.optionId)
    const text = asNonEmptyString(req.text) ?? asNonEmptyString(args.text)
    if (!ticketId || !promptId || ((optionId ? 1 : 0) + (text ? 1 : 0) !== 1)) {
      return { kind: 'invalid', error: 'invalid_answer_arguments' }
    }
    return { kind: 'answer_prompt', id, ticketId, promptId, optionId, text }
  }

  const botSelector = asNonEmptyString(req.bot) ?? asNonEmptyString(args.bot)
  const threadId =
    asNonEmptyString(req.thread_id) ??
    asNonEmptyString(req.threadId) ??
    asNonEmptyString(args.thread_id) ??
    asNonEmptyString(args.threadId)
  const rawTarget = asNonEmptyString(req.target) ?? asNonEmptyString(args.target)
  const target: BridgeTargetMode = rawTarget === 'home' ? 'home' : 'thread'
  const caller = asNonEmptyString(req.caller) ?? asNonEmptyString(args.caller)
  const reason = asNonEmptyString(req.reason)
  const { prompt, title } = buildBridgePrompt({ action, explicitPrompt, args, reason })

  return {
    kind: 'send',
    id,
    action,
    prompt,
    title,
    botSelector,
    threadId,
    target,
    caller,
    waitMs
  }
}

export function buildBridgeAsker(prompt: string, caller?: string): ConnectorAsker {
  return {
    userId: 'local-bridge-owner',
    name: caller || 'MCP Bridge',
    role: 'owner',
    place: { kind: 'direct_message', id: 'mcp-bridge' },
    text: prompt,
    context: []
  }
}
