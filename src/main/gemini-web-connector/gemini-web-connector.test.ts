import { mkdtemp, readFile, rm } from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Bot } from '../../shared/bot-types'
import { makeTestBot } from '../../shared/bots/bot.test-fixture'
import type { BotItem } from '../../shared/bots/bot-items'
import type { BotLaneView } from '../../shared/bots/bot-lanes'
import type {
  ConversationEvent,
  ConversationSnapshot
} from '../external-conversations/external-conversation-events'
import type { ExternalConversationHost } from '../external-conversations/external-conversation-host'
import type { ExternalConversationSeam } from '../external-conversations/external-conversation-seam'
import type {
  ConnectorStartInput,
  ConversationKey
} from '../external-conversations/external-conversation-types'
import { LocalBridgeConnector } from '../local-bridge-connector/local-bridge-connector'
import { GeminiWebConnector } from './gemini-web-connector'

const BOT: Bot = makeTestBot({
  id: 'bot-hakimi',
  name: '哈基米',
  agent: 'pi',
  folderWorkspaceId: 'folder-1'
})

const LANE_RELEASE: BotLaneView = {
  id: 'lane-release',
  botId: BOT.id,
  homeOf: 'owner',
  slug: 'release',
  name: 'Release Pipeline',
  purpose: 'Handle releases and updater checks',
  charterRevision: 1,
  currentChatId: 'chat-release-1',
  currentSessionId: 'session-release-1',
  state: 'active',
  sortOrder: 10,
  version: 1,
  createdAt: 1,
  updatedAt: 1,
  activeWorkerCount: 1,
  openItemCount: 2,
  itemCounts: { working: 1, needs_you: 1 }
}

const ITEM_42: BotItem = {
  uid: 'item-uid-42',
  number: 42,
  owner: { botId: BOT.id, name: BOT.name },
  lane: {
    id: LANE_RELEASE.id,
    slug: LANE_RELEASE.slug,
    name: LANE_RELEASE.name,
    state: 'active'
  },
  title: 'Ship Gemini Web connector',
  description: 'Route Gemini Web MCP calls into native Bot lanes and items',
  doneMeans: 'Tests pass on macOS and Windows',
  status: 'working',
  chat: { id: 'chat-release-1', kind: 'chat', title: 'Release Pipeline' },
  madeBy: null,
  question: null,
  closeNote: null,
  wait: null,
  links: [],
  version: 1,
  lastEventId: 'e1',
  othersLastEventId: 'e1',
  snoozedUntil: null,
  lastActivityAt: 100,
  createdAt: 100,
  updatedAt: 100,
  closedAt: null
}

function createFakeSeam() {
  let listener: ((event: ConversationSnapshot | ConversationEvent) => void) | null = null
  const starts: { key: ConversationKey; input: ConnectorStartInput }[] = []
  const seam = {
    watch: vi.fn(
      (
        _host: ExternalConversationHost,
        cb: (e: ConversationSnapshot | ConversationEvent) => void
      ) => {
        listener = cb
        return () => {
          listener = null
        }
      }
    ),
    linkedChat: vi.fn((_key: ConversationKey, _botId?: string) => ({
      sessionId: 'session-release-1',
      paneKey: 'chat:session-release-1'
    })),
    start: vi.fn(
      async (
        _host: ExternalConversationHost,
        key: ConversationKey,
        _deliveryId: string,
        input: ConnectorStartInput
      ) => {
        starts.push({ key, input })
        queueMicrotask(() => {
          listener?.({
            kind: 'turn-ended',
            conversation: key,
            paneKey: 'chat:session-release-1',
            turnId: 7,
            at: 1700000000000,
            origin: 'conversation',
            stopReason: 'end_turn',
            lastAssistantMessage: 'Routed to Release Pipeline for #42'
          } as unknown as ConversationEvent)
        })
        return { conversation: key, initial: { outcome: 'accepted' as const } }
      }
    ),
    send: vi.fn(async (_host: ExternalConversationHost, key: ConversationKey) => {
      queueMicrotask(() => {
        listener?.({
          kind: 'turn-ended',
          conversation: key,
          paneKey: 'chat:session-release-1',
          turnId: 8,
          at: 1700000000001,
          origin: 'conversation',
          stopReason: 'end_turn',
          lastAssistantMessage: 'Continued in Release Pipeline'
        } as unknown as ConversationEvent)
      })
      return { outcome: 'accepted' as const }
    }),
    cancel: vi.fn(async () => ({ outcome: 'accepted' as const })),
    answer: vi.fn(async () => ({ outcome: 'accepted' as const }))
  }
  return { seam: seam as unknown as ExternalConversationSeam, starts }
}

async function postMcp(url: string, body: unknown, origin?: string) {
  return await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(origin ? { origin } : {})
    },
    body: JSON.stringify(body)
  })
}

describe('GeminiWebConnector', () => {
  const dirs: string[] = []
  const stops: (() => void)[] = []

  afterEach(async () => {
    for (const stop of stops.splice(0)) {
      stop()
    }
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })

  async function setupConnector() {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'orca-gemini-web-test-'))
    dirs.push(dir)
    const { seam, starts } = createFakeSeam()
    const bridge = new LocalBridgeConnector({
      stateDir: path.join(dir, 'tickets'),
      botsEnabled: () => true,
      listBots: () => [BOT],
      listLanes: async () => [LANE_RELEASE],
      items: {
        listItems: async ({ laneId }) => ({
          items: !laneId || laneId === LANE_RELEASE.id ? [ITEM_42] : [],
          total: !laneId || laneId === LANE_RELEASE.id ? 1 : 0,
          counts: { working: 1 }
        }),
        getItem: async ({ selector }) =>
          selector === '#42' || selector === '42' || selector === ITEM_42.uid
            ? { item: ITEM_42, events: [] }
            : null
      },
      getSeam: () => seam,
      getConversationHost: () => ({}) as ExternalConversationHost
    })
    const connector = new GeminiWebConnector({
      stateDir: path.join(dir, 'gemini-web'),
      bridge,
      port: 0,
      machineName: 'MacBook-Pro-Test',
      botsEnabled: () => true,
      botCount: () => 1
    })
    stops.push(() => {
      connector.stop()
      bridge.stop()
    })
    expect(await connector.start()).toBe(true)
    const info = connector.getConnectionInfo()!
    return { dir, bridge, connector, info, seam, starts }
  }

  it('enforces secret key and Origin validation while exposing safe /health metadata', async () => {
    const { dir, info } = await setupConnector()

    const healthRes = await fetch(info.healthUrl)
    expect(healthRes.status).toBe(200)
    const health = (await healthRes.json()) as Record<string, unknown>
    expect(health.status).toBe('ok')
    expect(health.connector).toBe('orca-gemini-web')
    expect((health.machine as { name: string }).name).toBe('MacBook-Pro-Test')
    expect(JSON.stringify(health)).not.toContain(info.mcpPath.slice('/mcp/'.length))

    const badKey = await postMcp(
      `http://127.0.0.1:${info.port}/mcp/wrong-secret-key-value-1234567890`,
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      'https://gemini.google.com'
    )
    expect(badKey.status).toBe(401)

    const badOrigin = await postMcp(
      info.localMcpUrl,
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      'https://evil.example.com'
    )
    expect(badOrigin.status).toBe(403)

    const persisted = JSON.parse(
      await readFile(path.join(dir, 'gemini-web', 'connection.json'), 'utf8')
    ) as { ngrokCommand: string; cloudflaredCommand: string }
    expect(persisted.ngrokCommand).toContain(`127.0.0.1:${info.port}`)
    expect(persisted.cloudflaredCommand).toContain(`127.0.0.1:${info.port}`)
  })

  it('serves MCP initialize, tools/list, and whoami/lanes/items discovery with machine identity', async () => {
    const { info } = await setupConnector()

    const initRes = await postMcp(
      info.localMcpUrl,
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      'https://gemini.google.com'
    )
    expect(initRes.status).toBe(200)
    const initJson = (await initRes.json()) as {
      result: { protocolVersion: string; serverInfo: { name: string } }
    }
    expect(initJson.result.protocolVersion).toBe('2025-03-26')
    expect(initJson.result.serverInfo.name).toBe('orca-gemini-web:MacBook-Pro-Test')

    const toolsRes = await postMcp(
      info.localMcpUrl,
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      'https://gemini.google.com'
    )
    const toolsJson = (await toolsRes.json()) as { result: { tools: { name: string }[] } }
    expect(toolsJson.result.tools.map((t) => t.name)).toEqual([
      'orca_whoami',
      'orca_list_lanes',
      'orca_list_items',
      'orca_get_item',
      'orca_delegate_task',
      'orca_check_ticket',
      'orca_answer_prompt',
      'orca_cancel_ticket'
    ])

    const whoamiRes = await postMcp(info.localMcpUrl, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'orca_whoami', arguments: {} }
    })
    const whoamiPayload = (
      (await whoamiRes.json()) as { result: { structuredContent: Record<string, unknown> } }
    ).result.structuredContent
    expect(whoamiPayload.ok).toBe(true)
    expect((whoamiPayload.machine as { name: string }).name).toBe('MacBook-Pro-Test')
    const bots = whoamiPayload.bots as {
      name: string
      lanes: { slug: string; open_item_count: number }[]
    }[]
    expect(bots[0]?.lanes[0]?.slug).toBe('release')
    expect(bots[0]?.lanes[0]?.open_item_count).toBe(2)

    const itemsRes = await postMcp(info.localMcpUrl, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'orca_list_items', arguments: { bot: '哈基米', lane: 'release' } }
    })
    const itemsPayload = (
      (await itemsRes.json()) as { result: { structuredContent: Record<string, unknown> } }
    ).result.structuredContent
    expect(itemsPayload.ok).toBe(true)
    expect((itemsPayload.items as { ref: string; title: string }[])[0]?.ref).toBe('#42')
  })

  it('routes orca_delegate_task into the item’s native Bot Lane via bridge source with Gemini Web attribution', async () => {
    const { info, seam, starts } = await setupConnector()
    vi.mocked(seam.linkedChat).mockReturnValueOnce(null)

    const delegateRes = await postMcp(
      info.localMcpUrl,
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'orca_delegate_task',
          arguments: {
            bot: '哈基米',
            item: '#42',
            prompt: 'Run the updater tests and report back',
            wait_ms: 2000
          }
        }
      },
      'https://gemini.google.com'
    )
    expect(delegateRes.status).toBe(200)
    const payload = (
      (await delegateRes.json()) as { result: { structuredContent: Record<string, unknown> } }
    ).result.structuredContent

    expect(payload.ok).toBe(true)
    expect(payload.connector).toBe('orca-gemini-web')
    expect(payload.status).toBe('done')
    expect((payload.machine as { name: string }).name).toBe('MacBook-Pro-Test')
    expect((payload.lane as { id: string; slug: string }).slug).toBe('release')
    expect((payload.item as { ref: string; number: number }).ref).toBe('#42')
    expect(payload.reply).toBe('Routed to Release Pipeline for #42')

    expect(starts).toHaveLength(1)
    expect(starts[0]?.key.source).toBe('bridge')
    expect(starts[0]?.key.externalId).toBe(`gemini-web:${BOT.id}:${LANE_RELEASE.id}:${ITEM_42.uid}`)
    expect(starts[0]?.input.target).toEqual({
      kind: 'bot-lane',
      botId: BOT.id,
      laneId: LANE_RELEASE.id,
      laneSlug: 'release'
    })
    expect(starts[0]?.input.prompt).toContain('Gemini Web')
    expect(starts[0]?.input.prompt).toContain('Machine: MacBook-Pro-Test')
    expect(starts[0]?.input.prompt).toContain('Lane: Release Pipeline (release)')
    expect(starts[0]?.input.prompt).toContain('Item: #42 Ship Gemini Web connector')
  })

  it('rotates secret key in place, invalidating the old path and persisting the new one', async () => {
    const { dir, connector, info } = await setupConnector()
    const statusBefore = connector.getStatus()
    expect(statusBefore.running).toBe(true)
    expect(statusBefore.mcpPath).toBe(info.mcpPath)

    const rotated = await connector.rotateSecretKey()
    expect(rotated).not.toBeNull()
    expect(rotated!.mcpPath).not.toBe(info.mcpPath)
    expect(connector.getStatus().mcpPath).toBe(rotated!.mcpPath)

    const oldRes = await postMcp(
      info.localMcpUrl,
      { jsonrpc: '2.0', id: 20, method: 'ping' },
      'https://gemini.google.com'
    )
    expect(oldRes.status).toBe(401)

    const newRes = await postMcp(
      rotated!.localMcpUrl,
      { jsonrpc: '2.0', id: 21, method: 'ping' },
      'https://gemini.google.com'
    )
    expect(newRes.status).toBe(200)

    const persisted = JSON.parse(
      await readFile(path.join(dir, 'gemini-web', 'connection.json'), 'utf8')
    ) as { mcpPath: string }
    expect(persisted.mcpPath).toBe(rotated!.mcpPath)
  })
})
