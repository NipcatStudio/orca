import type { ConnectorAsker } from '../../shared/connectors/connector-cloud-contract'
import { buildBridgePrompt } from './local-bridge-prompt'

export { buildBridgePrompt } from './local-bridge-prompt'

export const DEFAULT_LOCAL_BRIDGE_SOCKET = '/tmp/orca-bridge.sock'
export const LOCAL_BRIDGE_MAX_LINE_BYTES = 1024 * 1024
export const LOCAL_BRIDGE_MAX_WAIT_MS = 25_000

export type BridgeTargetMode = 'thread' | 'home' | 'lane'
export type BridgeConnectorSource = 'bridge' | 'gemini_web'

export type NormalizedBridgeRequest =
  | { kind: 'ping'; id?: string }
  | { kind: 'whoami'; id?: string }
  | { kind: 'list_bots'; id?: string }
  | { kind: 'list_lanes'; id?: string; botSelector?: string }
  | {
      kind: 'list_items'
      id?: string
      botSelector?: string
      laneSelector?: string
      statuses?: string[]
      limit?: number
    }
  | {
      kind: 'get_item'
      id?: string
      botSelector?: string
      itemSelector: string
      eventsLimit?: number
    }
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
      laneSelector?: string
      itemSelector?: string
      threadId?: string
      target: BridgeTargetMode
      caller?: string
      waitMs: number
    }
  | { kind: 'invalid'; error: string }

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
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(Math.trunc(value))
  }
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined
  }
  const list = value.map((entry) => asNonEmptyString(entry)).filter((v): v is string => Boolean(v))
  return list.length > 0 ? list : undefined
}

function asPositiveInt(value: unknown, max: number): number | undefined {
  const num = Number(value)
  if (!Number.isFinite(num) || num <= 0) {
    return undefined
  }
  return Math.min(max, Math.trunc(num))
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function pickField(
  req: Record<string, unknown>,
  args: Record<string, unknown>,
  keys: readonly string[]
): string | undefined {
  for (const key of keys) {
    const fromReq = asNonEmptyString(req[key])
    if (fromReq) {
      return fromReq
    }
  }
  for (const key of keys) {
    const fromArgs = asNonEmptyString(args[key])
    if (fromArgs) {
      return fromArgs
    }
  }
  return undefined
}

export function parseBridgeRequestObject(req: Record<string, unknown>): NormalizedBridgeRequest {
  const args = asRecord(req.args)
  const id = asNonEmptyString(req.id)
  const waitMs = clampBridgeWaitMs(req.wait_ms ?? req.waitMs ?? args.wait_ms ?? args.waitMs)
  const explicitPrompt = pickField(req, args, ['prompt'])
  const action = asNonEmptyString(req.action) ?? (explicitPrompt ? 'send' : undefined)
  if (!action) {
    return { kind: 'invalid', error: 'invalid_action' }
  }

  const botSelector = pickField(req, args, ['bot'])
  const laneSelector = pickField(req, args, ['lane', 'lane_id', 'laneId', 'lane_slug', 'laneSlug'])
  const itemSelector = pickField(req, args, [
    'item',
    'item_uid',
    'itemUid',
    'item_number',
    'itemNumber'
  ])

  if (action === 'ping') {
    return { kind: 'ping', id }
  }
  if (action === 'whoami') {
    return { kind: 'whoami', id }
  }
  if (action === 'list_bots') {
    return { kind: 'list_bots', id }
  }
  if (action === 'list_lanes') {
    return { kind: 'list_lanes', id, botSelector }
  }
  if (action === 'list_items') {
    return {
      kind: 'list_items',
      id,
      botSelector,
      laneSelector,
      statuses: asStringArray(req.statuses ?? args.statuses),
      limit: asPositiveInt(req.limit ?? args.limit, 100)
    }
  }
  if (action === 'get_item') {
    return itemSelector
      ? {
          kind: 'get_item',
          id,
          botSelector,
          itemSelector,
          eventsLimit: asPositiveInt(req.events_limit ?? args.events_limit, 50)
        }
      : { kind: 'invalid', error: 'missing_item_selector' }
  }
  if (action === 'check_ticket') {
    const ticketId = pickField(req, args, ['ticket_id', 'ticketId'])
    return ticketId
      ? { kind: 'check_ticket', id, ticketId, waitMs }
      : { kind: 'invalid', error: 'missing_ticket_id' }
  }
  if (action === 'cancel_ticket') {
    const ticketId = pickField(req, args, ['ticket_id', 'ticketId'])
    return ticketId
      ? { kind: 'cancel_ticket', id, ticketId }
      : { kind: 'invalid', error: 'missing_ticket_id' }
  }
  if (action === 'answer_prompt') {
    const ticketId = pickField(req, args, ['ticket_id', 'ticketId'])
    const promptId = pickField(req, args, ['prompt_id', 'promptId'])
    const optionId = pickField(req, args, ['option_id', 'optionId'])
    const text = pickField(req, args, ['text'])
    if (!ticketId || !promptId || (optionId ? 1 : 0) + (text ? 1 : 0) !== 1) {
      return { kind: 'invalid', error: 'invalid_answer_arguments' }
    }
    return { kind: 'answer_prompt', id, ticketId, promptId, optionId, text }
  }

  const threadId = pickField(req, args, ['thread_id', 'threadId'])
  const rawTarget = pickField(req, args, ['target'])
  const target: BridgeTargetMode =
    rawTarget === 'home'
      ? 'home'
      : rawTarget === 'lane'
        ? 'lane'
        : rawTarget === 'thread'
          ? 'thread'
          : laneSelector
            ? 'lane'
            : 'thread'
  const caller = pickField(req, args, ['caller'])
  const reason = asNonEmptyString(req.reason)
  const { prompt, title } = buildBridgePrompt({ action, explicitPrompt, args, reason })

  return {
    kind: 'send',
    id,
    action,
    prompt,
    title,
    botSelector,
    laneSelector,
    itemSelector,
    threadId,
    target,
    caller,
    waitMs
  }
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
  return parseBridgeRequestObject(parsed as Record<string, unknown>)
}

export function buildBridgeAsker(
  prompt: string,
  caller?: string,
  placeId = 'mcp-bridge'
): ConnectorAsker {
  return {
    userId: 'local-bridge-owner',
    name: caller || 'MCP Bridge',
    role: 'owner',
    place: { kind: 'direct_message', id: placeId },
    text: prompt,
    context: []
  }
}
