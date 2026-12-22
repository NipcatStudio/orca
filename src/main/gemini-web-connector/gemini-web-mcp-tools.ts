import type { LocalBridgeConnector } from '../local-bridge-connector/local-bridge-connector'
import type { BridgeMachineInfo } from '../local-bridge-connector/local-bridge-tickets'

export type GeminiWebMcpToolDefinition = {
  name: string
  description: string
  annotations?: {
    readOnlyHint?: boolean
    destructiveHint?: boolean
    idempotentHint?: boolean
  }
  inputSchema: Record<string, unknown>
}

export const GEMINI_WEB_MCP_TOOLS: readonly GeminiWebMcpToolDefinition[] = [
  {
    name: 'orca_whoami',
    description:
      'Inspect this computer’s Orca host identity (machine name, platform) and list all Bots with their active Lanes and open Item counts. Call this first when working across multiple machines or lanes.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'orca_list_lanes',
    description:
      'List all Lanes for a specific Orca Bot (or the default Bot), including lane id, slug, name, purpose, current session id, and open Item counts.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        bot: {
          type: 'string',
          description: 'Optional Bot name or ID (defaults to active default Bot).'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'orca_list_items',
    description:
      'List tracked Orca Bot Items filtered by Bot, Lane (id, slug, or name), and optional statuses (defaults to open statuses: planned, working, waiting, needs_you).',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        bot: { type: 'string', description: 'Optional Bot name or ID.' },
        lane: { type: 'string', description: 'Optional Lane id, slug, or name.' },
        statuses: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['planned', 'working', 'waiting', 'needs_you', 'done', 'canceled']
          },
          description: 'Optional status filter.'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Max items to return (default 30).'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'orca_get_item',
    description:
      'Fetch full details of a specific Orca Bot Item by number (e.g. "#35" or "35") or uid, including description, done criteria, linked workers/PRs, and recent events.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      required: ['item'],
      properties: {
        bot: { type: 'string', description: 'Optional Bot name or ID.' },
        item: { type: 'string', description: 'Item number (e.g. "#35" or "35") or item uid.' },
        events_limit: { type: 'integer', minimum: 1, maximum: 50 }
      },
      additionalProperties: false
    }
  },
  {
    name: 'orca_delegate_task',
    description:
      'Send a task or message from Gemini Web into a native Orca Bot session, optionally targeting a specific Lane and/or Item. Because Gemini Web is external, local shell/git/code/permissioned actions are executed by the Orca Bot and its workers.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        bot: { type: 'string', description: 'Target Bot name or ID.' },
        lane: {
          type: 'string',
          description: 'Target Lane id, slug, or name. Auto-inferred from item if omitted.'
        },
        item: {
          type: 'string',
          description: 'Optional Orca Item number (e.g. "#35") or uid to bind this task to.'
        },
        target: {
          type: 'string',
          enum: ['lane', 'home', 'thread'],
          description: 'Routing mode: lane (default when lane/item given), home, or thread.'
        },
        prompt: { type: 'string', description: 'Natural-language task instructions for the Bot.' },
        command: { type: 'string', description: 'Optional shell command to run.' },
        cwd: { type: 'string', description: 'Optional working directory path.' },
        thread_id: {
          type: 'string',
          description: 'Optional thread_id to continue an existing conversation.'
        },
        wait_ms: {
          type: 'integer',
          minimum: 0,
          maximum: 25000,
          description: 'Milliseconds to wait for completion before returning (default 20000).'
        }
      },
      additionalProperties: true
    }
  },
  {
    name: 'orca_check_ticket',
    description:
      'Long-poll a previously delegated Orca ticket until it finishes or asks for user approval/input, returning full Bot/Lane/Item attribution and reply text.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      required: ['ticket_id'],
      properties: {
        ticket_id: { type: 'string', description: 'The ticket_id returned by orca_delegate_task.' },
        wait_ms: {
          type: 'integer',
          minimum: 0,
          maximum: 25000,
          description: 'Long-poll wait time in ms (default 20000).'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'orca_answer_prompt',
    description:
      'Answer a pending approval or question prompt on a running Orca ticket (provide either option_id or text).',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: 'object',
      required: ['ticket_id', 'prompt_id'],
      properties: {
        ticket_id: { type: 'string' },
        prompt_id: { type: 'string' },
        option_id: { type: 'string' },
        text: { type: 'string' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'orca_cancel_ticket',
    description: 'Cancel an active delegated Orca ticket.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      required: ['ticket_id'],
      properties: {
        ticket_id: { type: 'string' }
      },
      additionalProperties: false
    }
  }
] as const

export async function invokeGeminiWebMcpTool(
  bridge: LocalBridgeConnector,
  machine: BridgeMachineInfo,
  name: string,
  rawArgs: Record<string, unknown>
): Promise<{ isError: boolean; payload: Record<string, unknown> }> {
  const args = rawArgs ?? {}
  let request: Record<string, unknown>
  switch (name) {
    case 'orca_whoami':
      request = { action: 'whoami' }
      break
    case 'orca_list_lanes':
      request = { action: 'list_lanes', bot: args.bot }
      break
    case 'orca_list_items':
      request = {
        action: 'list_items',
        bot: args.bot,
        lane: args.lane,
        statuses: args.statuses,
        limit: args.limit
      }
      break
    case 'orca_get_item':
      request = {
        action: 'get_item',
        bot: args.bot,
        item: args.item,
        events_limit: args.events_limit
      }
      break
    case 'orca_delegate_task':
      request = {
        action: 'delegate_task',
        wait_ms: args.wait_ms ?? 20_000,
        caller: 'Gemini Web',
        ...args
      }
      break
    case 'orca_check_ticket':
      request = {
        action: 'check_ticket',
        ticket_id: args.ticket_id,
        wait_ms: args.wait_ms ?? 20_000
      }
      break
    case 'orca_answer_prompt':
      request = {
        action: 'answer_prompt',
        ticket_id: args.ticket_id,
        prompt_id: args.prompt_id,
        option_id: args.option_id,
        text: args.text
      }
      break
    case 'orca_cancel_ticket':
      request = {
        action: 'cancel_ticket',
        ticket_id: args.ticket_id
      }
      break
    default:
      return {
        isError: true,
        payload: { ok: false, connector: 'orca-gemini-web', machine, error: `unknown_tool:${name}` }
      }
  }
  const payload = await bridge.dispatchRequest(request, { source: 'gemini_web', machine })
  return { isError: payload.ok === false, payload }
}
