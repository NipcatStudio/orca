import { PluginLocalChannelProvider } from './plugin-local-channel-provider'
import { CONNECTOR_SOURCES } from '../../shared/connectors/external-conversation-link'
import { describe, expect, it, vi } from 'vitest'
import type {
  LocalChannelProvider,
  LocalChannelStatusSummary
} from '../../shared/connectors/local-channel-contract'
import { leaveEligibleBatch } from './external-conversation-leave-eligibility'
import { LocalChannelRegistry, resolveChannelDispatch } from './local-channel-registry'

function providerOf(
  source: string,
  overrides: Partial<LocalChannelProvider> = {}
): LocalChannelProvider {
  return {
    source,
    descriptor: {
      source,
      displayName: source,
      capabilities: { outbox: true, leaveThread: true, askerImages: false, itemTopics: false },
      pluginKey: 'acme.channel'
    },
    status: vi.fn(async () => null),
    sendReply: vi.fn(async () => ({ ok: true as const, status: 'posted' as const })),
    act: vi.fn(async () => ({ ok: true as const, result: {} })),
    react: vi.fn(async () => ({ ok: true as const })),
    ...overrides
  }
}

function builtInOf(source: string): LocalChannelProvider {
  return {
    source,
    status: vi.fn(async () => null),
    sendReply: vi.fn(async () => ({ ok: true as const, status: 'posted' as const })),
    act: vi.fn(async () => ({ ok: true as const, result: {} })),
    react: vi.fn(async () => ({ ok: true as const }))
  }
}

describe('LocalChannelRegistry with a plugin-contributed channel', () => {
  it('mounts any well-formed source, dispatches it locally and lists it, with no core change', async () => {
    const registry = new LocalChannelRegistry()
    const unregister = registry.register(providerOf('testchan'))

    expect(resolveChannelDispatch(registry, 'testchan').kind).toBe('local')
    expect(resolveChannelDispatch(registry, 'slack').kind).toBe('cloud')
    expect(registry.catalog()).toEqual([
      {
        source: 'testchan',
        displayName: 'testchan',
        capabilities: { outbox: true, leaveThread: true, askerImages: false, itemTopics: false },
        pluginKey: 'acme.channel'
      }
    ])
    expect(registry.withCapability('outbox').map((provider) => provider.source)).toEqual([
      'testchan'
    ])

    unregister()
    expect(resolveChannelDispatch(registry, 'testchan').kind).toBe('cloud')
    expect(registry.catalog()).toEqual([])
  })

  it('never guesses between outbox accounts or accepts an account from another source', () => {
    const provider = new PluginLocalChannelProvider({
      declaration: {
        source: 'testchan',
        pluginKey: 'acme.channel',
        displayName: 'Test',
        capabilities: { outbox: true, leaveThread: false, askerImages: false, itemTopics: false }
      },
      callWorker: async () => null,
      journal: () => null,
      hostName: () => 'host'
    })
    provider.announce({ accounts: ['testchan:a'] })
    expect(provider.replyAccount()).toEqual({ account: 'testchan:a' })
    provider.announce({ accounts: ['testchan:a', 'testchan:b'] })
    expect(() => provider.replyAccount()).toThrow()
    expect(() => provider.announce({ accounts: ['another:a'] })).toThrow()
    expect(() => provider.replyAccount('another:a')).toThrow()
    expect(provider.replyAccount('testchan:b')).toEqual({ account: 'testchan:b' })
  })

  it('refuses a source that is not a channel id', () => {
    const registry = new LocalChannelRegistry()
    expect(() => registry.register(providerOf('Not A Source'))).toThrow()
    for (const source of CONNECTOR_SOURCES) {
      expect(() => registry.register(providerOf(source))).toThrow()
    }
  })

  it('keeps the live provider when a stale one is unregistered after a replacement', async () => {
    const registry = new LocalChannelRegistry()
    const first = providerOf('testchan')
    const second = providerOf('testchan', { status: vi.fn(async () => null) })
    const unregisterFirst = registry.register(first)
    const unregisterSecond = registry.register(second)

    unregisterFirst()
    expect(registry.get('testchan')).toBe(second)
    unregisterSecond()
    expect(registry.get('testchan')).toBeNull()
  })

  it('hands a source Orca ships to a plugin, and gives it back when the plugin goes', () => {
    const registry = new LocalChannelRegistry()
    const builtIn = builtInOf('testchan')
    const plugin = providerOf('testchan')
    registry.register(builtIn)
    let changes = 0
    const stopWatchingChanges = registry.onChange(() => {
      changes += 1
    })

    expect(registry.takeover('testchan')).toBeNull()
    const release = registry.register(plugin, plugin.descriptor, { takeOverBuiltIn: true })

    // A plugin serves the source now: the built-in runtime reads this and stands down.
    expect(registry.takeover('testchan')).toEqual({ pluginKey: 'acme.channel' })
    expect(registry.get('testchan')).toBe(plugin)
    expect(changes).toBeGreaterThan(0)

    release()

    // Only the plugin went away: the built-in one is mounted again, so the channel keeps working.
    expect(registry.takeover('testchan')).toBeNull()
    expect(registry.get('testchan')).toBe(builtIn)
    stopWatchingChanges()
  })

  it('leaves a source another plugin already serves to that plugin', () => {
    const registry = new LocalChannelRegistry()
    registry.register(providerOf('testchan'))
    registry.register(providerOf('testchan', { descriptor: undefined }), undefined, {
      takeOverBuiltIn: true
    })

    // No built-in provider was held aside, so nothing reads this as a takeover.
    expect(registry.takeover('testchan')).toBeNull()
  })

  it('answers a channel-agnostic status summary from the provider', async () => {
    const summary: LocalChannelStatusSummary = {
      configured: true,
      enabled: true,
      connected: true,
      state: 'ready'
    }
    const registry = new LocalChannelRegistry()
    registry.register(providerOf('testchan', { statusSummary: vi.fn(async () => summary) }))

    await expect(registry.statusSummary('bot-1', 'testchan')).resolves.toEqual(summary)
    await expect(registry.statusSummary('bot-1', 'slack')).resolves.toBeNull()
  })

  it('lets a channel’s own thread refs make a batch leave-eligible, as the built-in ones do', async () => {
    const registry = new LocalChannelRegistry()
    const unregister = registry.register(
      providerOf('testchan', {
        threadKeyOfRef: (ref) => {
          const [scheme, room, chat, root] = (ref ?? '').split(':')
          return scheme === 'testchan' && room && chat && root ? `${room}:${chat}:${root}` : null
        }
      })
    )

    expect(
      await leaveEligibleBatch(
        {
          bot: { kind: 'bot', botId: 'bot-1' },
          source: 'testchan',
          externalId: 'room1:chat1:root1'
        },
        { role: 'owner', messageRef: 'testchan:room1:chat1:root1:msg1' }
      )
    ).toEqual({ leaveEligible: true })
    expect(
      await leaveEligibleBatch(
        {
          bot: { kind: 'bot', botId: 'bot-1' },
          source: 'testchan',
          externalId: 'room1:chat1:root1'
        },
        { role: 'owner', messageRef: 'testchan:room9:chat9:root9:msg1' }
      )
    ).toEqual({})

    unregister()
    expect(
      await leaveEligibleBatch(
        {
          bot: { kind: 'bot', botId: 'bot-1' },
          source: 'testchan',
          externalId: 'room1:chat1:root1'
        },
        { role: 'owner', messageRef: 'testchan:room1:chat1:root1:msg1' }
      )
    ).toEqual({})
  })
})
