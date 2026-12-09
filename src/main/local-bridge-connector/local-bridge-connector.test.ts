import { mkdtempSync, rmSync } from 'node:fs'
import * as net from 'node:net'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Bot } from '../../shared/bot-types'
import type {
  ConversationEvent,
  ConversationSnapshot,
  ConversationWatchListener
} from '../external-conversations/external-conversation-events'
import type { ExternalConversationHost } from '../external-conversations/external-conversation-host'
import type { ExternalConversationSeam } from '../external-conversations/external-conversation-seam'
import type {
  ConnectorMessage,
  ConnectorStartInput,
  ConversationKey,
  Delivery
} from '../external-conversations/external-conversation-types'
import { LocalBridgeConnector } from './local-bridge-connector'

type BridgeTestResponse = {
  ok?: boolean
  connector?: string
  summary?: string
  status?: string
  ticket_id?: string
  thread_id?: string
  session_id?: string
  reply?: string
  default_bot?: { id: string; name: string } | null
  bots?: unknown[]
  prompt?: unknown
}

function sendSocketJson(
  socketPath: string,
  payload: Record<string, unknown>
): Promise<BridgeTestResponse> {
  return new Promise((resolve, reject) => {
    const client = net.createConnection({ path: socketPath })
    client.setEncoding('utf8')
    let buffer = ''
    client.on('connect', () => {
      client.write(`${JSON.stringify(payload)}\n`)
    })
    client.on('data', (chunk: string) => {
      buffer += chunk
      const idx = buffer.indexOf('\n')
      if (idx !== -1) {
        const line = buffer.slice(0, idx)
        client.end()
        resolve(JSON.parse(line) as BridgeTestResponse)
      }
    })
    client.on('error', reject)
  })
}

function makeFakeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: 'bot-hakimi',
    name: '哈基米',
    agent: 'claude',
    folderWorkspaceId: 'ws-hakimi',
    members: [],
    slack: null,
    linear: null,
    github: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  } as Bot
}

function createFakeSeamHarness() {
  let listener: ConversationWatchListener | null = null
  const linkedSessions = new Map<string, { sessionId: string; paneKey: string; botId: string }>()
  const starts: { key: ConversationKey; deliveryId: string; input: ConnectorStartInput }[] = []
  const sends: { key: ConversationKey; deliveryId: string; message: ConnectorMessage }[] = []
  const cancels: { key: ConversationKey; turnId?: number }[] = []
  const answers: { key: ConversationKey; promptId: string; answer: unknown }[] = []

  const emit = (event: ConversationEvent) => {
    listener?.(event)
  }

  const seam = {
    watch: (_host: ExternalConversationHost, watchListener: ConversationWatchListener) => {
      listener = watchListener
      const snapshot: ConversationSnapshot = { kind: 'snapshot', conversations: [] }
      watchListener(snapshot)
      return () => {
        if (listener === watchListener) {
          listener = null
        }
      }
    },
    start: async (
      _host: ExternalConversationHost,
      key: ConversationKey,
      deliveryId: string,
      input: ConnectorStartInput
    ) => {
      starts.push({ key, deliveryId, input })
      const sessionId = `sess-${starts.length}`
      const paneKey = `chat:${sessionId}`
      linkedSessions.set(key.externalId, {
        sessionId,
        paneKey,
        botId: input.target.botId
      })
      return { conversation: key, initial: { outcome: 'accepted' as const } }
    },
    send: async (
      _host: ExternalConversationHost,
      key: ConversationKey,
      deliveryId: string,
      message: ConnectorMessage
    ): Promise<Delivery> => {
      sends.push({ key, deliveryId, message })
      return { outcome: 'accepted' }
    },
    linkedChat: (key: ConversationKey, botId?: string) => {
      const found = linkedSessions.get(key.externalId)
      if (!found || (botId && found.botId !== botId)) {
        return null
      }
      return {
        workspace: { worktreeId: 'ws-hakimi', sshHostId: null },
        link: {
          source: key.source,
          externalId: key.externalId,
          sessionId: found.sessionId,
          paneKey: found.paneKey,
          agent: 'claude' as const,
          bot: { kind: 'bot' as const, botId: found.botId },
          createdAt: 1
        }
      }
    },
    cancel: async (
      _host: ExternalConversationHost,
      key: ConversationKey,
      _id: string,
      turnId?: number
    ): Promise<Delivery> => {
      cancels.push({ key, turnId })
      return { outcome: 'accepted' }
    },
    answer: async (
      _host: ExternalConversationHost,
      key: ConversationKey,
      promptId: string,
      answer: unknown
    ): Promise<Delivery> => {
      answers.push({ key, promptId, answer })
      return { outcome: 'accepted' }
    }
  } as unknown as ExternalConversationSeam

  return { seam, emit, starts, sends, cancels, answers }
}

describe('LocalBridgeConnector', () => {
  const tempDirs: string[] = []
  const connectors: LocalBridgeConnector[] = []

  afterEach(() => {
    while (connectors.length > 0) {
      connectors.pop()?.stop()
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })

  function setupConnector() {
    const dir = mkdtempSync(path.join(tmpdir(), 'orca-bridge-test-'))
    tempDirs.push(dir)
    const socketPath = path.join(dir, 'bridge.sock')
    const stateDir = path.join(dir, 'tickets')
    const harness = createFakeSeamHarness()
    const bot = makeFakeBot()
    const connector = new LocalBridgeConnector({
      socketPath,
      stateDir,
      botsEnabled: () => true,
      listBots: () => [bot],
      getSeam: () => harness.seam,
      getConversationHost: () => ({}) as ExternalConversationHost
    })
    connectors.push(connector)
    return { connector, socketPath, harness, bot }
  }

  it('answers ping and list_bots over the local Unix socket', async () => {
    const { connector, socketPath } = setupConnector()
    expect(await connector.start()).toBe(true)

    const pong = await sendSocketJson(socketPath, { action: 'ping' })
    expect(pong.ok).toBe(true)
    expect(pong.connector).toBe('orca-native')
    expect(pong.summary).toBe('pong')

    const bots = await sendSocketJson(socketPath, { action: 'list_bots' })
    expect(bots.ok).toBe(true)
    expect(bots.default_bot).toEqual({ id: 'bot-hakimi', name: '哈基米' })
    expect(bots.bots).toHaveLength(1)
  })

  it('triggers a native Bot thread session and resolves event-driven wait_ms on turn-ended', async () => {
    const { connector, socketPath, harness } = setupConnector()
    await connector.start()

    const pendingCall = sendSocketJson(socketPath, {
      action: 'orca_task',
      args: {
        cwd: '/workspace/orca-nipcat',
        instructions: '推送分支并触发 workflow'
      },
      reason: '需要推送权限',
      wait_ms: 5000
    })

    while (harness.starts.length === 0) {
      await new Promise((r) => setTimeout(r, 10))
    }
    const started = harness.starts[0]!
    expect(started.key.source).toBe('bridge')
    expect(started.input.target).toEqual({ kind: 'bot', botId: 'bot-hakimi' })
    expect(started.input.prompt).toContain('推送分支并触发 workflow')

    harness.emit({
      kind: 'turn-started',
      conversation: started.key,
      worktreeId: 'ws-hakimi',
      paneKey: 'chat:sess-1',
      at: 1000,
      deliveryId: started.deliveryId
    })
    connector.recordBotReply({
      externalId: started.key.externalId,
      text: '已推送 main 与特性分支',
      turnId: 1000
    })
    harness.emit({
      kind: 'turn-ended',
      conversation: started.key,
      worktreeId: 'ws-hakimi',
      paneKey: 'chat:sess-1',
      turnId: 1000,
      stopReason: 'end_turn',
      lastAssistantMessage: '云端 sync-upstream.yml 已成功触发。',
      at: 1250,
      origin: 'delivery'
    })

    const response = await pendingCall
    expect(response.ok).toBe(true)
    expect(response.status).toBe('done')
    expect(response.thread_id).toBe(started.key.externalId)
    expect(response.session_id).toBe('sess-1')
    expect(response.reply).toContain('已推送 main 与特性分支')
    expect(response.reply).toContain('云端 sync-upstream.yml 已成功触发。')

    const followUp = await sendSocketJson(socketPath, {
      prompt: '顺便把运行链接发我',
      thread_id: response.thread_id,
      wait_ms: 0
    })
    expect(followUp.ok).toBe(true)
    expect(harness.starts).toHaveLength(1)
    expect(harness.sends).toHaveLength(1)
    expect(harness.sends[0]!.message.text).toBe('顺便把运行链接发我')
  })

  it('surfaces waiting_approval prompts and supports answer_prompt and cancel_ticket', async () => {
    const { connector, socketPath, harness } = setupConnector()
    await connector.start()

    const queued = await sendSocketJson(socketPath, {
      prompt: '执行高危清理命令',
      wait_ms: 0
    })
    expect(queued.ok).toBe(true)
    const key = harness.starts[0]!.key

    harness.emit({
      kind: 'prompt',
      conversation: key,
      worktreeId: 'ws-hakimi',
      paneKey: 'chat:sess-1',
      prompt: {
        promptId: 'prompt-42',
        question: '确认删除旧构建产物吗？',
        options: [{ id: 'approve', label: '允许' }]
      }
    })

    const checked = await sendSocketJson(socketPath, {
      action: 'check_ticket',
      ticket_id: queued.ticket_id
    })
    expect(checked.status).toBe('waiting_approval')
    expect(checked.prompt).toEqual({
      prompt_id: 'prompt-42',
      question: '确认删除旧构建产物吗？',
      options: [{ id: 'approve', label: '允许' }]
    })

    const answered = await sendSocketJson(socketPath, {
      action: 'answer_prompt',
      ticket_id: queued.ticket_id,
      prompt_id: 'prompt-42',
      option_id: 'approve'
    })
    expect(answered.ok).toBe(true)
    expect(harness.answers).toHaveLength(1)

    const cancelled = await sendSocketJson(socketPath, {
      action: 'cancel_ticket',
      ticket_id: queued.ticket_id
    })
    expect(cancelled.ok).toBe(true)
    expect(cancelled.status).toBe('cancelled')
    expect(harness.cancels).toHaveLength(1)
  })
})
