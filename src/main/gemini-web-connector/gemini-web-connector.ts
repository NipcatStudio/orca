import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { LocalBridgeConnector } from '../local-bridge-connector/local-bridge-connector'
import type { BridgeMachineInfo } from '../local-bridge-connector/local-bridge-tickets'
import {
  type GeminiWebConnectionInfo,
  isAllowedGeminiWebOrigin,
  loadOrCreateGeminiWebMachineInfo,
  loadOrCreateGeminiWebSecretKey,
  verifyGeminiWebSecretKey,
  writeGeminiWebConnectionInfo
} from './gemini-web-auth'
import { GEMINI_WEB_MCP_TOOLS } from './gemini-web-mcp-tools'
import {
  corsHeaders,
  handleGeminiWebJsonRpc,
  type JsonRpcRequest,
  readHttpBody,
  sendJson
} from './gemini-web-rpc'

import type { GeminiWebConnectorStatus } from '../../shared/connectors/gemini-web-connector-types'

export const DEFAULT_GEMINI_WEB_PORT = 3106

export type GeminiWebConnectorDeps = {
  stateDir: string
  bridge: LocalBridgeConnector
  port?: number
  machineName?: string
  appVersion?: string
  botsEnabled: () => boolean
  botCount: () => number
}

/**
 * Cross-platform (macOS & Windows) native Orca Gemini Web Connector.
 * Exposes a stateless Streamable HTTP MCP endpoint (`/mcp/<secret_key>`) compatible with
 * Google Gemini Web Developer Mode, routing tasks into native Orca Bot/Lane/Item sessions.
 */
export class GeminiWebConnector {
  private server: http.Server | null = null
  private secretKey: string | null = null
  private machine: BridgeMachineInfo | null = null
  private activePort: number | null = null
  private connectionInfo: GeminiWebConnectionInfo | null = null
  private stopped = false

  constructor(private readonly deps: GeminiWebConnectorDeps) {}

  getConnectionInfo(): GeminiWebConnectionInfo | null {
    return this.connectionInfo
  }

  getPort(): number | null {
    return this.activePort
  }

  getMachine(): BridgeMachineInfo | null {
    return this.machine
  }

  getStatus(): GeminiWebConnectorStatus {
    const info = this.connectionInfo
    const running = Boolean(this.server && this.activePort !== null && info)
    return {
      running,
      disabled: process.env.ORCA_GEMINI_WEB_DISABLED === '1',
      machine: this.machine,
      host: '127.0.0.1',
      port: running ? this.activePort : null,
      mcpPath: running ? info!.mcpPath : null,
      localMcpUrl: running ? info!.localMcpUrl : null,
      healthUrl: running ? info!.healthUrl : null,
      ngrokCommand: running ? info!.ngrokCommand : null,
      cloudflaredCommand: running ? info!.cloudflaredCommand : null,
      toolsCount: GEMINI_WEB_MCP_TOOLS.length,
      botsEnabled: this.deps.botsEnabled(),
      botCount: this.deps.botCount(),
      updatedAt: running ? info!.updatedAt : null
    }
  }

  async rotateSecretKey(): Promise<GeminiWebConnectionInfo | null> {
    if (!this.server || this.activePort === null || !this.machine) {
      return null
    }
    this.secretKey = await loadOrCreateGeminiWebSecretKey(this.deps.stateDir, true)
    this.connectionInfo = this.buildConnectionInfo(this.activePort, this.secretKey, this.machine)
    await writeGeminiWebConnectionInfo(this.deps.stateDir, this.connectionInfo)
    console.info(
      `[gemini-web-connector] rotated secret key on 127.0.0.1:${this.activePort} (machine=${this.machine.name}; secret path redacted)`
    )
    return this.connectionInfo
  }

  async start(): Promise<boolean> {
    if (this.stopped || this.server) {
      return Boolean(this.server)
    }
    this.secretKey = await loadOrCreateGeminiWebSecretKey(this.deps.stateDir)
    this.machine = await loadOrCreateGeminiWebMachineInfo(
      this.deps.stateDir,
      this.deps.machineName
    )
    const envPort = process.env.ORCA_GEMINI_WEB_PORT?.trim()
    const parsedEnvPort = envPort ? Number(envPort) : NaN
    const desiredPort =
      this.deps.port ??
      (Number.isInteger(parsedEnvPort) && parsedEnvPort >= 0 && parsedEnvPort <= 65535
        ? parsedEnvPort
        : DEFAULT_GEMINI_WEB_PORT)

    const bound = await this.listenOnPort(desiredPort)
    if (!bound && desiredPort !== 0) {
      await this.listenOnPort(0)
    }
    if (!this.server || this.activePort === null || !this.secretKey || !this.machine) {
      return false
    }
    const port = this.activePort
    this.connectionInfo = this.buildConnectionInfo(port, this.secretKey, this.machine)
    await writeGeminiWebConnectionInfo(this.deps.stateDir, this.connectionInfo)
    console.info(
      `[gemini-web-connector] listening on 127.0.0.1:${port} (machine=${this.machine.name}, tools=${GEMINI_WEB_MCP_TOOLS.length}; secret path redacted)`
    )
    return true
  }

  private buildConnectionInfo(
    port: number,
    secretKey: string,
    machine: BridgeMachineInfo
  ): GeminiWebConnectionInfo {
    const mcpPath = `/mcp/${secretKey}`
    return {
      connector: 'orca-gemini-web',
      machine,
      host: '127.0.0.1',
      port,
      mcpPath,
      localMcpUrl: `http://127.0.0.1:${port}${mcpPath}`,
      healthUrl: `http://127.0.0.1:${port}/health`,
      ngrokCommand: `ngrok http 127.0.0.1:${port}`,
      cloudflaredCommand: `cloudflared tunnel --url http://127.0.0.1:${port}`,
      updatedAt: new Date().toISOString()
    }
  }

  stop(): void {
    this.stopped = true
    const server = this.server
    this.server = null
    this.activePort = null
    server?.close()
  }

  private listenOnPort(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const server = http.createServer((req, res) => {
        void this.handleHttp(req, res).catch((err) => {
          console.warn('[gemini-web-connector] request error:', err)
          if (!res.headersSent) {
            sendJson(res, 500, { error: 'internal_error' })
          }
        })
      })
      const onError = (err: NodeJS.ErrnoException) => {
        console.warn(`[gemini-web-connector] could not bind 127.0.0.1:${port}:`, err.message)
        resolve(false)
      }
      server.once('error', onError)
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', onError)
        const addr = server.address() as AddressInfo | null
        this.server = server
        this.activePort = addr?.port ?? port
        resolve(true)
      })
    })
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = url.pathname
    const port = this.activePort ?? DEFAULT_GEMINI_WEB_PORT

    if (pathname === '/health' && req.method === 'GET') {
      sendJson(res, 200, {
        status: 'ok',
        connector: 'orca-gemini-web',
        machine: this.machine,
        port,
        tools: GEMINI_WEB_MCP_TOOLS.length,
        bots_enabled: this.deps.botsEnabled(),
        bots_count: this.deps.botCount()
      })
      return
    }

    if (!pathname.startsWith('/mcp/')) {
      sendJson(res, 404, { error: 'not_found' })
      return
    }

    const origin = req.headers.origin
    if (!isAllowedGeminiWebOrigin(origin, port)) {
      sendJson(res, 403, { error: 'origin_not_allowed' })
      return
    }
    const cors = corsHeaders(origin)
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors)
      res.end()
      return
    }

    const providedKey = pathname.slice('/mcp/'.length).replace(/\/+$/, '')
    if (!this.secretKey || !verifyGeminiWebSecretKey(providedKey, this.secretKey)) {
      sendJson(res, 401, { error: 'unauthorized' }, cors)
      return
    }

    if (req.method === 'DELETE') {
      res.writeHead(204, cors)
      res.end()
      return
    }
    if (req.method !== 'POST') {
      sendJson(
        res,
        405,
        { error: 'method_not_allowed' },
        { ...cors, allow: 'POST, DELETE, OPTIONS' }
      )
      return
    }

    let rawBody: string
    try {
      rawBody = await readHttpBody(req)
    } catch (error) {
      const tooLarge = error instanceof Error && error.message === 'payload_too_large'
      sendJson(
        res,
        tooLarge ? 413 : 400,
        { error: tooLarge ? 'payload_too_large' : 'read_failed' },
        cors
      )
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(rawBody)
    } catch {
      sendJson(
        res,
        400,
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
        cors
      )
      return
    }

    const rpcContext = {
      bridge: this.deps.bridge,
      machine: this.machine,
      appVersion: this.deps.appVersion
    }

    if (Array.isArray(parsed)) {
      const responses = (
        await Promise.all(
          parsed.map((item) => handleGeminiWebJsonRpc(item as JsonRpcRequest, rpcContext))
        )
      ).filter((entry): entry is Record<string, unknown> => entry !== null)
      if (responses.length === 0) {
        res.writeHead(202, cors)
        res.end()
        return
      }
      sendJson(res, 200, responses, cors)
      return
    }

    const response = await handleGeminiWebJsonRpc(parsed as JsonRpcRequest, rpcContext)
    if (response === null) {
      res.writeHead(202, cors)
      res.end()
      return
    }
    sendJson(res, 200, response, cors)
  }
}
