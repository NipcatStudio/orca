#!/usr/bin/env node
// The GemLatch connector: GemLatch's two modes as MCP tools an Orca agent calls directly.
// Mode 1 registers the loopback gateway that makes Gemini Web a local coding agent; mode 2 dispatches
// work to Gemini Web through `gemlatch delegate` and reports exactly how each run ended.
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { describeConfig, resolveConnectorConfig } from './config.mjs'
import {
  buildDelegateArgs,
  buildDoctorArgs,
  buildTaskStatusArgs,
  buildWaitArgs,
  GemlatchArgumentError,
  retryAfterOf,
  readTaskId,
  runGemlatch
} from './gemlatch-cli.mjs'
import { connectorRegistration, gatewayRegistration, probeGateway } from './gateway.mjs'
import { readGatewayKey } from './secrets.mjs'

export const SERVER_NAME = 'gemlatch-connector'
export const SERVER_VERSION = '1.0.0'
const SERVER_INSTRUCTIONS =
  "GemLatch keeps Gemini Web as a coding agent. Use gemlatch_delegate to hand a task to Gemini Web, gemlatch_wait or gemlatch_task_status to follow it, gemlatch_doctor to check the gateway and Chrome CDP, and gemlatch_gateway_registration to wire mode 1. A run that exits 4 stopped on Gemini Web's native Allow/Deny card: ask your user to answer it, and never click it yourself."

/** The verified behaviour of GemLatch v0.6.1, repeated in the tools so no agent has to guess. */
export const VERIFIED_FACTS = {
  auto_approved_tools: [
    'workspace_snapshot',
    'code_outline',
    'code_search',
    'batch_read',
    'git_diff',
    'get_pending_task'
  ],
  report_task_done:
    "always raises Gemini Web's native Allow/Deny card; CLI delegation then exits 4 needs_human",
  unreported_turns:
    'Gemini Web may skip the nonce protocol; delegation then exits 7 completed_unreported',
  new_chat:
    '--new-chat does not start a new chat while the previous Gemini Web turn is still generating; the task lands in the same chat_url',
  rate_limited: 'exit code 15 carries retry_after_sec'
}

const TOOLS = [
  {
    name: 'gemlatch_gateway_status',
    description:
      'Check the local GemLatch mode 1 gateway: its /health answer, which tools it exposes, whether delegate mode is on, its workspace root and filesystem mode, and whether the gateway key file exists with 0600 permissions. The key itself is never returned. Read-only tools (workspace_snapshot, code_outline, code_search, batch_read, git_diff, get_pending_task) are auto-approved in Gemini Web; report_task_done is not, it raises the native Allow/Deny card every time.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'gemlatch_gateway_registration',
    description:
      "Return the two registrations that wire GemLatch up, both without the gateway key. `gemini-devmode` is the Streamable HTTP MCP app to paste into gemini.google.com Developer Mode (the endpoint is loopback with the key masked; run the printed command to read the real key yourself). `orca` is the stdio command server to add in Orca's MCP settings or a project MCP file; it holds no secret because the connector reads the key file at run time, so it may be committed. Not for Gemini Web: a public HTTPS endpoint is a Google requirement and the connector never opens a tunnel.",
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          enum: ['both', 'gemini-devmode', 'orca'],
          description: 'Which registration to return. Default both.'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'gemlatch_delegate',
    description:
      "Hand one task to Gemini Web through `gemlatch delegate` and report how it ended. Pass prompt or taskFile (never both), plus optional mention, template, acceptance commands, acceptance notes, constraints, timeoutSec, workspace and port. Returns exit_code, reason and next step: 0 completed, 4 needs_human (Gemini Web's native Allow/Deny card appeared; only a human may answer it, auto-clicking is forbidden), 7 completed_unreported (Gemini Web answered without report_task_done, so a person must read the turn), 15 rate_limited with retry_after_sec. Passing --new-chat (the default here) does not start a fresh chat while the previous Gemini Web turn is still generating: the task lands in the same chat_url, so compare chat_url before assuming a clean chat.",
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Inline task prompt.' },
        taskFile: {
          type: 'string',
          description: 'Path to a markdown/text task file; conflicts with prompt.'
        },
        mention: { type: 'string', description: 'Custom MCP App name to @-mention, without @.' },
        template: {
          type: 'string',
          enum: ['recon', 'build', 'test', 'review'],
          description: 'Task template GemLatch injects into get_pending_task.'
        },
        acceptance: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Server-side acceptance commands run on report_task_done; preset:<name> works.'
        },
        acceptanceNote: {
          type: 'array',
          items: { type: 'string' },
          description: 'Plain-text acceptance criteria passed to Gemini Web.'
        },
        constraint: {
          type: 'array',
          items: { type: 'string' },
          description: 'Task constraints Gemini Web must respect.'
        },
        timeoutSec: { type: 'number', description: 'Overall delegation timeout in seconds.' },
        continueChat: {
          type: 'boolean',
          description:
            'Reuse the previous Gemini Web chat (--continue) instead of asking for a new one.'
        },
        workspace: { type: 'string', description: 'Workspace directory to delegate inside.' },
        port: {
          type: 'number',
          description: 'Local gateway port; defaults to the connector config.'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'gemlatch_wait',
    description:
      'Wait for a delegated task and return its compact report (`gemlatch wait`). Use it after a delegate run that timed out at the connector or exited 4/7: the gateway keeps the task, so waiting never duplicates work.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Task id from gemlatch_delegate.' },
        timeoutSec: { type: 'number', description: 'How long to wait, in seconds.' },
        port: { type: 'number', description: 'Local gateway port.' }
      },
      required: ['taskId'],
      additionalProperties: false
    }
  },
  {
    name: 'gemlatch_task_status',
    description:
      'Read one task, or the latest tasks, from the gateway task bus: status, MCP heartbeat, chat_url and report path (`gemlatch task status`).',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Task id; omit for the latest tasks.' },
        port: { type: 'number', description: 'Local gateway port.' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'gemlatch_doctor',
    description:
      'Run `gemlatch doctor --format json`: gateway, tunnel, Chrome CDP and Gemini Web readiness as structured checks. Pass skipCdp to check only mode 1.',
    inputSchema: {
      type: 'object',
      properties: {
        skipCdp: { type: 'boolean', description: 'Skip the delegate and Chrome CDP checks.' },
        port: { type: 'number', description: 'Local gateway port.' },
        cdpPort: { type: 'number', description: 'Chrome DevTools Protocol port.' }
      },
      additionalProperties: false
    }
  }
]

function textResult(payload, { isError = false } = {}) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {})
  }
}

function delegateNextStep(result) {
  if (result.outcome === 'success') {
    return 'Read the report, then verify the change in the workspace.'
  }
  if (result.reason === 'needs_human') {
    return 'Ask your user to answer the Allow/Deny card in the Gemini Web tab. Do not click it, script it or bypass it.'
  }
  if (result.reason === 'completed_unreported') {
    return 'Gemini Web answered without report_task_done. Read the last Gemini Web turn and either re-dispatch or accept the work by hand.'
  }
  if (result.reason === 'rate_limited') {
    const wait = retryAfterOf(result)
    return wait === null
      ? 'Gemini Web is rate limiting; wait before retrying.'
      : `Gemini Web is rate limiting; retry in ${wait}s.`
  }
  if (result.reason === 'connector_timeout') {
    return 'The connector stopped waiting. Call gemlatch_wait with this task id; the gateway still holds the task.'
  }
  return 'Read stderr, then run gemlatch_doctor.'
}

async function runCliTool(input, buildArgs, { followsTask = false } = {}) {
  const config = resolveConnectorConfig()
  let args
  try {
    args = buildArgs(input, config)
  } catch (error) {
    if (error instanceof GemlatchArgumentError) {
      return textResult(
        { ok: false, reason: 'invalid_arguments', message: error.message },
        { isError: true }
      )
    }
    throw error
  }
  const result = await runGemlatch(config, args)
  return textResult({
    ok: result.exit_code === 0,
    ...result,
    needs_human: result.exit_code === 4,
    task_id: readTaskId(result),
    ...(followsTask
      ? { next_step: delegateNextStep(result) }
      : { next_step: 'Read the tool output, then run gemlatch_doctor if it looks wrong.' })
  })
}
async function callTool(name, args) {
  const input = args && typeof args === 'object' ? args : {}
  switch (name) {
    case 'gemlatch_gateway_status': {
      const config = resolveConnectorConfig()
      const health = await probeGateway(config)
      const key = readGatewayKey(config.keyFile)
      return textResult({
        ok: health.reachable,
        config: describeConfig(config),
        gateway: health,
        key_file: {
          path: key.path,
          found: Boolean(key.key),
          mode: key.mode === null ? null : `0${key.mode.toString(8)}`,
          ...(key.problem ? { problem: key.problem } : {})
        },
        verified_facts: VERIFIED_FACTS
      })
    }
    case 'gemlatch_gateway_registration': {
      const config = resolveConnectorConfig()
      const target = typeof input.target === 'string' ? input.target : 'both'
      const registrations = []
      if (target === 'both' || target === 'gemini-devmode') {
        registrations.push(gatewayRegistration(config))
      }
      if (target === 'both' || target === 'orca') {
        registrations.push(connectorRegistration(config))
      }
      return textResult({ ok: true, config: describeConfig(config), registrations })
    }
    case 'gemlatch_delegate':
      return await runCliTool(input, buildDelegateArgs, { followsTask: true })
    case 'gemlatch_wait':
      return await runCliTool(input, buildWaitArgs, { followsTask: true })
    case 'gemlatch_task_status':
      return await runCliTool(input, buildTaskStatusArgs)
    case 'gemlatch_doctor':
      return await runCliTool(input, buildDoctorArgs)
    default:
      return textResult(
        { ok: false, reason: 'unknown_tool', message: `No tool named ${name}.` },
        { isError: true }
      )
  }
}

function respond(message) {
  const { id, method, params } = message ?? {}
  if (method === undefined) {
    return null
  }
  if (id === undefined) {
    // A notification: `notifications/initialized` and friends need no answer.
    return null
  }
  const ok = (result) => ({ jsonrpc: '2.0', id, result })
  if (method === 'initialize') {
    const requested = params?.protocolVersion
    return ok({
      protocolVersion: typeof requested === 'string' ? requested : '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      instructions: SERVER_INSTRUCTIONS
    })
  }
  if (method === 'ping') {
    return ok({})
  }
  if (method === 'tools/list') {
    return ok({ tools: TOOLS })
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }
}

async function respondToCall(message) {
  const { id, params } = message ?? {}
  try {
    const result = await callTool(params?.name, params?.arguments)
    return { jsonrpc: '2.0', id, result }
  } catch (error) {
    return {
      jsonrpc: '2.0',
      id,
      result: textResult(
        {
          ok: false,
          reason: 'connector_error',
          message: error instanceof Error ? error.message : String(error)
        },
        { isError: true }
      )
    }
  }
}

export async function serve({ input = process.stdin, output = process.stdout } = {}) {
  const lines = createInterface({ input, crlfDelay: Infinity })
  for await (const line of lines) {
    if (line.trim() === '') {
      continue
    }
    let message
    try {
      message = JSON.parse(line)
    } catch {
      output.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`
      )
      continue
    }
    const answer =
      message?.method === 'tools/call' ? await respondToCall(message) : respond(message)
    if (answer) {
      output.write(`${JSON.stringify(answer)}\n`)
    }
  }
}

/** The operator's own view: the real endpoint with the key, printed to a terminal, never to an agent. */
async function printGatewayUrl() {
  const config = resolveConnectorConfig()
  const { key, path, problem } = readGatewayKey(config.keyFile)
  if (!key) {
    process.stderr.write(
      `gemlatch connector: no usable gateway key at ${path ?? 'an unset path'}. ${problem ?? ''}\n`
    )
    process.exitCode = 1
    return
  }
  if (problem) {
    process.stderr.write(`gemlatch connector: ${problem}\n`)
  }
  process.stdout.write(`${config.gatewayUrl.replace(/\/+$/, '')}/mcp/${key}\n`)
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href

if (invokedDirectly) {
  const flag = process.argv[2]
  if (flag === '--print-gateway-url') {
    await printGatewayUrl()
  } else if (flag === '--print-config') {
    process.stdout.write(`${JSON.stringify(describeConfig(resolveConnectorConfig()), null, 2)}\n`)
  } else if (flag === '--help' || flag === '-h') {
    process.stdout.write(
      [
        'gemlatch-connector — GemLatch mode 1 and mode 2 as MCP tools.',
        '',
        'With no flag it speaks MCP over stdio (newline-delimited JSON-RPC 2.0).',
        '  --print-gateway-url  print the loopback MCP endpoint with its key for a human to paste',
        '  --print-config       print the resolved connector config, key masked',
        '  --help               this text',
        ''
      ].join('\n')
    )
  } else {
    await serve()
  }
}
