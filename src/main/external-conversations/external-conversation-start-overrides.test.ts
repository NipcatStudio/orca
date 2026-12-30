import { PLUGIN_CHANNEL_HOST_API } from '#shared/plugins/workers/plugin-host-api-channel'
import { testPluginManifest } from '../plugins/plugin-service.test-fixture'
import { OrcaRuntimeService } from '../runtime/orca-runtime'
import { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import { DeliveryReceipts } from './external-conversation-delivery-receipts'
import { quietSeamDeps } from './external-conversation-seam-deps.test-fixture'
import { ExternalConversationSeam } from './external-conversation-seam'
import { installPluginLocalChannels } from '../plugins/local-channels/plugin-local-channels-install'
import * as runtimeHost from './external-conversation-runtime-host'
import * as chatSend from './external-conversation-chat-send'
import { describe, expect, it, vi } from 'vitest'
import type {
  ExternalConversationBot,
  ExternalConversationLink
} from '#shared/connectors/external-conversation-link'
import type { ExternalConversationLinkStore } from './external-conversation-links'
import { botChatFor, connectorSessionOverrides } from './external-conversation-bots'
import type { ConversationBots } from './external-conversation-bots'
import { botConversations } from '../bots/chats/bot-conversations'
import { chatLink } from './external-conversation-chat-delivery'
import { makeTestBot } from '../bots/core/bot.test-fixture'

const KEY = { source: 'testchan', externalId: 'thread-1' }
const BOT_TARGET: ExternalConversationBot = { kind: 'bot', botId: 'bot-1' }
const emptyStore: ExternalConversationLinkStore = {
  getRepos: () => [],
  getWorktreeMeta: () => undefined,
  setWorktreeMeta: () => {},
  getAllWorktreeMeta: () => ({}),
  getFolderWorkspaces: () => [],
  getFolderWorkspace: () => undefined,
  updateFolderWorkspace: () => {}
}

describe('channel start overrides', () => {
  it('treats blank overrides as absent and refuses an unknown agent', () => {
    expect(connectorSessionOverrides(undefined)).toEqual({ ok: true, overrides: undefined })
    expect(connectorSessionOverrides({ agent: ' ', model: '', effort: '\t' })).toEqual({
      ok: true,
      overrides: undefined
    })
    expect(
      connectorSessionOverrides({
        agent: ' claude ',
        model: ' claude-opus-4-6 ',
        effort: ' high '
      })
    ).toEqual({
      ok: true,
      overrides: { agent: 'claude', model: 'claude-opus-4-6', effort: 'high' }
    })
    expect(connectorSessionOverrides({ agent: 'not an agent!' })).toEqual({
      ok: false,
      refusal: 'unsupported_agent',
      overrides: undefined
    })
  })

  it('passes overrides to a new bot topic opener and omits them by default', async () => {
    const open = vi.fn(async () => ({
      worktreeId: 'folder:home',
      sessionId: 'session-1',
      agent: 'claude' as const
    }))
    const bots: ConversationBots = {
      refusal: () => null,
      open,
      workLinks: async () => []
    }
    const bot = { kind: 'bot' as const, botId: 'bot-1' }
    await botChatFor(emptyStore, bots, KEY, bot, {})
    expect(open).toHaveBeenLastCalledWith(bot, { key: KEY })
    const overrides = { agent: 'claude', model: 'claude-opus-4-6', effort: 'high' }
    await botChatFor(emptyStore, bots, KEY, bot, { overrides })
    expect(open).toHaveBeenLastCalledWith(bot, { key: KEY, overrides })
    await expect(
      botChatFor(emptyStore, bots, KEY, bot, { overrides: { agent: 'not an agent!' } })
    ).resolves.toEqual({ outcome: 'refused', reason: 'unsupported_agent' })
  })

  it('applies overrides only to a new bot topic chat, not bot-chat or bot-lane targets', async () => {
    const bot = makeTestBot({ id: 'bot-1', agent: 'codex' })
    const startSession = vi.fn(async () => 'session-new')
    const ensureChat = vi.fn(async () => 'session-chat')
    const ensureLaneChat = vi.fn(async () => 'session-lane')
    const conversations = botConversations({
      bots: { enabled: () => true, list: () => [bot] },
      ensureChat,
      ensureLaneChat,
      launchOptions: () => ({}),
      startSession,
      botWork: { pullRequests: async () => [] }
    })
    const overrides = { agent: 'claude', model: 'claude-opus-4-6', effort: 'high' }
    await conversations.open(BOT_TARGET, { key: KEY })
    expect(startSession).toHaveBeenLastCalledWith(bot, [{ kind: 'unknown' }])
    expect(startSession.mock.calls.at(-1)).toHaveLength(2)
    const opened = await conversations.open(BOT_TARGET, {
      key: KEY,
      overrides
    })
    expect(startSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ agent: 'claude' }),
      [{ kind: 'unknown' }],
      overrides
    )
    expect(opened.agent).toBe('claude')
    expect(chatLink(KEY, opened).agent).toBe('claude')
    await conversations.open({ kind: 'bot-chat', botId: 'bot-1' }, { key: KEY, overrides })
    expect(ensureChat).toHaveBeenLastCalledWith('bot-1')
    await conversations.open(
      { kind: 'bot-lane', botId: 'bot-1', laneId: 'lane-1' },
      {
        key: KEY,
        overrides
      }
    )
    expect(ensureLaneChat).toHaveBeenLastCalledWith(bot, 'lane-1')
    expect(startSession).toHaveBeenCalledTimes(2)
    await expect(
      conversations.open(BOT_TARGET, {
        key: KEY,
        overrides: { model: 'claude-opus-4-6', effort: 'bogus' }
      })
    ).rejects.toThrow('invalid_effort')
  })
})

it('validates effort only after receipt replay and topic or lane reuse', async () => {
  const runtime = new OrcaRuntimeService()
  const db = new OrchestrationDb(':memory:')
  const bot = makeTestBot({ launch: { model: 'gpt-5.6-sol' }, localChannels: { testchan: {} } })
  const folder = {
    id: bot.folderWorkspaceId,
    externalConversations: new Array<ExternalConversationLink>()
  }
  const seam = new ExternalConversationSeam(
    quietSeamDeps({
      store: {
        ...emptyStore,
        getFolderWorkspaces: () => [folder],
        getFolderWorkspace: () => folder,
        updateFolderWorkspace: (_, patch) => {
          Object.assign(folder, patch)
        }
      },
      receipts: new DeliveryReceipts(() => db)
    })
  )
  const pluginKey = 'samples.channel'
  try {
    runtime.parts.bots.getExternalConversationSeam = () => seam
    vi.spyOn(runtime.parts.bots.records, 'assertEnabled').mockImplementation(() => {})
    vi.spyOn(runtime.parts.host, 'requireStore')
    vi.mocked(runtime.parts.host.requireStore, { partial: true }).mockReturnValue({
      getBots: () => [bot],
      getRepos: () => [],
      getAllWorktreeMeta: () => ({})
    })
    const sessions: string[] = []
    vi.spyOn(chatSend, 'deliverToChat').mockImplementation(async (_, link) => {
      sessions.push(link.sessionId)
      return { outcome: 'accepted' }
    })
    vi.spyOn(runtimeHost, 'runtimeConversationHost').mockReturnValue({
      bots: botConversations({
        bots: { enabled: () => true, list: () => [bot] },
        ensureChat: async () => 'chat',
        ensureLaneChat: async () => 'lane',
        launchOptions: () => ({}),
        startSession: async () => 'topic',
        botWork: { pullRequests: async () => [] }
      })
    })
    const manifest = testPluginManifest({
      manifestVersion: 2,
      id: 'channel',
      engines: { orca: '>=1.4.328' },
      execution: 'trusted-worker',
      main: 'worker.js',
      capabilities: [{ kind: 'bots:channel' }],
      contributes: {
        localChannels: [{ source: KEY.source, displayName: 'Test', capabilities: {} }]
      }
    })
    const services = installPluginLocalChannels(
      {
        getDiscovered: () => [
          {
            pluginKey,
            manifest,
            isDev: true,
            rootDir: '.',
            consentFingerprint: 'test',
            contentHash: null
          }
        ],
        isApprovedPlugin: () => true,
        onChanged: () => () => {},
        findApprovedPlugin: () => null,
        workerState: () => ({ state: 'stopped' }),
        eventDelivery: {
          ensureWorker: async () => {
            throw new Error('unexpected worker')
          }
        },
        captureLog: () => () => {}
      },
      runtime
    )!
    const start = (deliveryId: string, externalId = KEY.externalId, laneId?: string) =>
      services.start({
        pluginKey,
        ...PLUGIN_CHANNEL_HOST_API['channel.seam.start'].params.parse({
          source: KEY.source,
          externalId,
          deliveryId,
          laneId,
          agent: 'codex',
          botId: bot.id,
          effort: 'ultra',
          prompt: 'hello'
        })
      })
    expect(await start('first')).toMatchObject({ outcome: 'started' })
    bot.launch = { model: 'gpt-5.5' }
    expect(await start('first')).toMatchObject({ outcome: 'started' })
    expect(await start('linked')).toMatchObject({ outcome: 'started' })
    expect(await start('lane', 'thread-2', 'lane-1')).toMatchObject({ outcome: 'started' })
    expect(await start('new', 'thread-3')).toEqual({ outcome: 'refused', reason: 'invalid_effort' })
    expect(sessions).toEqual(['topic', 'topic', 'lane'])
  } finally {
    vi.restoreAllMocks()
    seam.dispose('connectors_disabled')
    db.close()
  }
})
