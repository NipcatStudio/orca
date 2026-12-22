import * as runtimeHost from './external-conversation-runtime-host'
import { expect, it, vi } from 'vitest'
import { OrcaRuntimeService } from '../runtime/orca-runtime'
import { DeliveryReceipts } from './external-conversation-delivery-receipts'
import { ExternalConversationSeam } from './external-conversation-seam'
import { pluginChannelBridgeServices } from './plugin-channel-host-services'

it.each(['chat news', 'watched'])(
  'rolls back a failed %s registration before retry',
  async (stage) => {
    const runtime = new OrcaRuntimeService()
    let panes = 0
    let fail = true
    const seam = new ExternalConversationSeam({
      store: {
        getRepos: () => [],
        getWorktreeMeta: () => undefined,
        setWorktreeMeta: () => {},
        getAllWorktreeMeta: () => ({})
      },
      receipts: new DeliveryReceipts(() => {
        throw new Error('unexpected delivery')
      }),
      onWorkspaceRemoved: () => () => {},
      readHookRow: () => null,
      onAgentPaneChange: () => {
        panes++
        return () => {
          panes--
        }
      },
      watched: () => {
        if (fail && stage === 'watched') {
          throw new Error('watched failed')
        }
      }
    })
    runtime.parts.bots.getExternalConversationSeam = () => seam
    const received: unknown[] = []
    const { services } = pluginChannelBridgeServices({
      runtime,
      calls: {
        notify: (_, _method, _source, event) => received.push(event),
        call: async () => null
      },
      requireChannel: () => ({ pluginKey: 'acme.channel' }),
      botsOf: () => [],
      items: () => runtime.parts.bots.botItems.store(),
      lanes: () => []
    })
    const input = { pluginKey: 'acme.channel', source: 'testchan', progress: 'thinking' as const }
    const tell = () =>
      seam.tellTurnEnd({
        kind: 'turn-ended',
        conversation: { source: input.source, externalId: 'thread' },
        worktreeId: 'home',
        paneKey: 'pane',
        turnId: 1,
        stopReason: null,
        at: 2
      })
    const host = vi.spyOn(runtimeHost, 'runtimeConversationHost').mockReturnValue({
      chat: {
        current: () => null,
        ensure: async () => null,
        onChanged: () => {
          if (fail && stage === 'chat news') {
            throw new Error('chat news failed')
          }
          return () => {}
        }
      }
    })
    try {
      await expect(services.watch(input)).rejects.toThrow(`${stage} failed`)
      expect(panes).toBe(0)
      expect(seam['sourceProgress'].size).toBe(0)
      expect(tell()).toBe(false)
      fail = false
      await services.watch(input)
      expect(seam['sourceProgress'].get(input.source)).toBe('thinking')
      expect(tell()).toBe(true)
      expect(received).toHaveLength(1)
      await services.unwatch(input)
      expect(tell()).toBe(false)
      expect(panes).toBe(0)
      expect(seam['sourceProgress'].size).toBe(0)
    } finally {
      host.mockRestore()
      seam.dispose('connectors_disabled')
    }
  }
)
