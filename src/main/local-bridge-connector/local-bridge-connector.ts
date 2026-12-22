import { chmod, lstat, mkdir, unlink } from 'node:fs/promises'
import * as net from 'node:net'
import * as path from 'node:path'
import type { Bot } from '../../shared/bot-types'
import type { BotRosterEntry } from '../../shared/bot-roster'
import type { ExternalConversationHost } from '../external-conversations/external-conversation-host'
import type { ExternalConversationSeam } from '../external-conversations/external-conversation-seam'
import { dispatchBridgeRequestLine, dispatchBridgeRequestObject } from './local-bridge-dispatch'
import {
  DEFAULT_LOCAL_BRIDGE_SOCKET,
  LOCAL_BRIDGE_MAX_LINE_BYTES,
  type BridgeConnectorSource
} from './local-bridge-protocol'
import { applyBridgeSeamEvent } from './local-bridge-seam-events'
import type { BridgeItemsProvider, BridgeLanesProvider } from './local-bridge-targets'
import { type BridgeMachineInfo, BridgeTicketStore } from './local-bridge-tickets'

export type {
  BridgeMachineInfo,
  BridgeTicketRecord,
  BridgeTicketStatus
} from './local-bridge-tickets'

export type LocalBridgeConnectorDeps = {
  socketPath?: string
  stateDir?: string
  defaultBotSelector?: string
  machine?: BridgeMachineInfo
  isFenced?: () => boolean
  botsEnabled: () => boolean
  listBots: () => readonly Bot[]
  roster?: () => Promise<readonly BotRosterEntry[]>
  listLanes?: BridgeLanesProvider
  items?: BridgeItemsProvider
  getSeam: () => ExternalConversationSeam | null
  getConversationHost: () => ExternalConversationHost
}

/**
 * Native local Connector inside Orca that accepts requests over a local Unix domain socket
 * (POSIX) and in-process calls (cross-platform, used by GeminiWebConnector), triggering real
 * Orca Bot / Lane sessions through `ExternalConversationSeam`.
 */
export class LocalBridgeConnector {
  readonly socketPath: string
  private readonly store: BridgeTicketStore
  private server: net.Server | null = null
  private readonly clients = new Set<net.Socket>()
  private unwatchSeam: (() => void) | null = null
  private watchedSeam: ExternalConversationSeam | null = null
  private ownedSocket = false
  private stopped = false
  private hydrated = false

  constructor(private readonly deps: LocalBridgeConnectorDeps) {
    this.socketPath =
      deps.socketPath ?? process.env.ORCA_BRIDGE_SOCK?.trim() ?? DEFAULT_LOCAL_BRIDGE_SOCKET
    this.store = new BridgeTicketStore(deps.stateDir ?? null)
  }

  async ensureHydrated(): Promise<void> {
    if (this.hydrated) {
      return
    }
    this.hydrated = true
    await this.store.hydrate()
  }

  async start(): Promise<boolean> {
    if (this.stopped) {
      return false
    }
    await this.ensureHydrated()
    if (this.server || process.platform === 'win32') {
      return Boolean(this.server)
    }
    if (!path.isAbsolute(this.socketPath)) {
      console.warn('[local-bridge-connector] socketPath must be absolute:', this.socketPath)
      return false
    }
    const available = await this.prepareSocketPath()
    if (!available || this.stopped) {
      return false
    }
    return await new Promise<boolean>((resolve) => {
      const server = net.createServer((socket) => this.handleClient(socket))
      const onStartError = (error: Error) => {
        console.warn('[local-bridge-connector] could not bind socket:', error.message)
        this.server = null
        resolve(false)
      }
      server.once('error', onStartError)
      server.listen(this.socketPath, () => {
        server.removeListener('error', onStartError)
        server.on('error', (err) =>
          console.warn('[local-bridge-connector] socket server error:', err.message)
        )
        void chmod(this.socketPath, 0o600).catch(() => undefined)
        this.server = server
        this.ownedSocket = true
        resolve(true)
      })
    })
  }

  stop(): void {
    this.stopped = true
    this.unwatchSeam?.()
    this.unwatchSeam = null
    this.watchedSeam = null
    for (const client of this.clients) {
      client.destroy()
    }
    this.clients.clear()
    const server = this.server
    this.server = null
    server?.close()
    if (this.ownedSocket) {
      this.ownedSocket = false
      void unlink(this.socketPath).catch(() => undefined)
    }
    this.store.dispose()
  }

  /** Cross-platform in-process dispatch used by GeminiWebConnector and tests. */
  async dispatchRequest(
    request: Record<string, unknown>,
    options?: { source?: BridgeConnectorSource; machine?: BridgeMachineInfo }
  ): Promise<Record<string, unknown>> {
    await this.ensureHydrated()
    return dispatchBridgeRequestObject(
      {
        store: this.store,
        source: options?.source ?? 'bridge',
        machine: options?.machine ?? this.deps.machine,
        defaultBotSelector: this.deps.defaultBotSelector,
        isFenced: this.deps.isFenced,
        botsEnabled: this.deps.botsEnabled,
        listBots: this.deps.listBots,
        roster: this.deps.roster,
        listLanes: this.deps.listLanes,
        items: this.deps.items,
        getSeam: this.deps.getSeam,
        getConversationHost: this.deps.getConversationHost,
        ensureWatching: (seam, host) => this.ensureWatching(seam, host)
      },
      request
    )
  }

  /** Called by `connector.reply` RPC when a Bot inside a `source: 'bridge'` session runs `orca bot reply`. */
  recordBotReply(input: { externalId: string; text: string; turnId?: number | null }): boolean {
    const ticket = this.store.findLatestForThread(input.externalId)
    if (!ticket) {
      return false
    }
    if (input.text.trim()) {
      ticket.explicitReplies.push(input.text.trim())
      this.store.saveAndNotify(ticket)
    }
    return true
  }

  private async prepareSocketPath(): Promise<boolean> {
    try {
      const stat = await lstat(this.socketPath)
      if (!stat.isSocket()) {
        console.warn('[local-bridge-connector] refusing non-socket path:', this.socketPath)
        return false
      }
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        await mkdir(path.dirname(this.socketPath), { recursive: true })
        return true
      }
      return false
    }
    if ((await this.probeExistingSocket()) === 'active') {
      console.warn('[local-bridge-connector] socket already in use:', this.socketPath)
      return false
    }
    try {
      await unlink(this.socketPath)
      return true
    } catch (error) {
      return error instanceof Error && 'code' in error && error.code === 'ENOENT'
    }
  }

  private probeExistingSocket(): Promise<'active' | 'stale'> {
    return new Promise((resolve) => {
      const probe = net.createConnection({ path: this.socketPath })
      const finish = (state: 'active' | 'stale') => {
        probe.destroy()
        resolve(state)
      }
      probe.once('connect', () => finish('active'))
      probe.once('error', () => finish('stale'))
      probe.setTimeout(400, () => finish('active'))
    })
  }

  private ensureWatching(seam: ExternalConversationSeam, host: ExternalConversationHost): void {
    if (this.watchedSeam === seam && this.unwatchSeam) {
      return
    }
    this.unwatchSeam?.()
    this.watchedSeam = seam
    this.unwatchSeam = seam.watch(host, (event) => {
      try {
        applyBridgeSeamEvent(this.store, seam, event)
      } catch (err) {
        console.warn('[local-bridge-connector] seam event error:', err)
      }
    })
  }

  private handleRequestLine(rawLine: string): Promise<Record<string, unknown>> {
    return dispatchBridgeRequestLine(
      {
        store: this.store,
        source: 'bridge',
        machine: this.deps.machine,
        defaultBotSelector: this.deps.defaultBotSelector,
        isFenced: this.deps.isFenced,
        botsEnabled: this.deps.botsEnabled,
        listBots: this.deps.listBots,
        roster: this.deps.roster,
        listLanes: this.deps.listLanes,
        items: this.deps.items,
        getSeam: this.deps.getSeam,
        getConversationHost: this.deps.getConversationHost,
        ensureWatching: (seam, host) => this.ensureWatching(seam, host)
      },
      rawLine
    )
  }

  private handleClient(socket: net.Socket): void {
    this.clients.add(socket)
    socket.setEncoding('utf8')
    socket.on('error', () => {})
    socket.on('close', () => this.clients.delete(socket))
    let buffer = ''
    let chain = Promise.resolve()
    socket.on('data', (chunk: string) => {
      buffer += chunk
      if (Buffer.byteLength(buffer) > LOCAL_BRIDGE_MAX_LINE_BYTES) {
        socket.destroy()
        return
      }
      let nl = buffer.indexOf('\n')
      while (nl !== -1) {
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 1)
        nl = buffer.indexOf('\n')
        if (!line.trim()) {
          continue
        }
        chain = chain.then(async () => {
          const response = await this.handleRequestLine(line).catch((err: unknown) => ({
            ok: false,
            connector: 'orca-native',
            error: err instanceof Error ? err.message : String(err)
          }))
          if (!socket.destroyed && socket.writable) {
            socket.write(`${JSON.stringify(response)}\n`)
          }
        })
      }
    })
  }
}
