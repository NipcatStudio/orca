import type * as http from 'node:http'
import type { LocalBridgeConnector } from '../local-bridge-connector/local-bridge-connector'
import type { BridgeMachineInfo } from '../local-bridge-connector/local-bridge-tickets'
import { GEMINI_WEB_MCP_TOOLS, invokeGeminiWebMcpTool } from './gemini-web-mcp-tools'

const MAX_MCP_BODY_BYTES = 16 * 1024 * 1024
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05'
])

export type JsonRpcRequest = {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

export function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>
): void {
  const encoded = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders
  })
  res.end(encoded)
}

export function corsHeaders(origin: string | undefined): Record<string, string> {
  if (!origin) {
    return {}
  }
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'POST, DELETE, OPTIONS',
    'access-control-allow-headers': 'content-type, accept, mcp-protocol-version, mcp-session-id',
    vary: 'Origin'
  }
}

export async function readHttpBody(req: http.IncomingMessage): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > MAX_MCP_BODY_BYTES) {
        reject(new Error('payload_too_large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

export async function handleGeminiWebJsonRpc(
  req: JsonRpcRequest,
  context: {
    bridge: LocalBridgeConnector
    machine: BridgeMachineInfo | null
    appVersion?: string
  }
): Promise<Record<string, unknown> | null> {
  if (!req || typeof req !== 'object' || typeof req.method !== 'string') {
    return {
      jsonrpc: '2.0',
      id: req?.id ?? null,
      error: { code: -32600, message: 'Invalid Request' }
    }
  }
  const isNotification = req.id === undefined
  if (req.method === 'notifications/initialized' || req.method === 'notifications/cancelled') {
    return null
  }
  if (req.method === 'ping') {
    return isNotification ? null : { jsonrpc: '2.0', id: req.id, result: {} }
  }
  if (req.method === 'initialize') {
    const requestedVersion =
      typeof req.params?.protocolVersion === 'string' ? req.params.protocolVersion : '2025-03-26'
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
      ? requestedVersion
      : '2025-03-26'
    return {
      jsonrpc: '2.0',
      id: req.id ?? null,
      result: {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: {
          name: `orca-gemini-web:${context.machine?.name ?? 'local'}`,
          version: context.appVersion ?? '1.0.0'
        },
        instructions:
          'Orca Gemini Web Connector: call orca_whoami first to inspect this computer’s Bots, Lanes, and open Items. Delegate local/permissioned work via orca_delegate_task specifying bot, lane, and optional item.'
      }
    }
  }
  if (req.method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id: req.id ?? null,
      result: { tools: GEMINI_WEB_MCP_TOOLS }
    }
  }
  if (req.method === 'tools/call') {
    const toolName = typeof req.params?.name === 'string' ? req.params.name : ''
    const toolArgs =
      req.params?.arguments && typeof req.params.arguments === 'object'
        ? (req.params.arguments as Record<string, unknown>)
        : {}
    const machine = context.machine ?? {
      id: 'unknown',
      name: 'local',
      hostname: 'local',
      platform: process.platform
    }
    const { isError, payload } = await invokeGeminiWebMcpTool(
      context.bridge,
      machine,
      toolName,
      toolArgs
    )
    return {
      jsonrpc: '2.0',
      id: req.id ?? null,
      result: {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        structuredContent: payload,
        ...(isError ? { isError: true } : {})
      }
    }
  }
  return isNotification
    ? null
    : {
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32601, message: `Method not found: ${req.method}` }
      }
}
