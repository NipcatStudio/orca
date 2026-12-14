import { expect, it, vi } from 'vitest'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { pluginChannelBridgeServices } from './plugin-channel-host-services'

it('rolls back the source progress mode when a seam watch throws', async () => {
  const setSourceProgress = vi.fn()
  const watch = vi.fn(() => {
    throw new Error('snapshot failed')
  })
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: watch reads only the seam and calls registry helpers.
  const runtime = {
    getExternalConversationSeam: () => ({ watch, setSourceProgress }),
    botItems: { store: () => ({}) }
  } as unknown as OrcaRuntimeService
  const { services } = pluginChannelBridgeServices({
    runtime,
    calls: { notify: vi.fn() } as never,
    requireChannel: () => ({ pluginKey: 'acme.channel' }),
    botsOf: () => [],
    items: () => ({}) as never,
    lanes: () => []
  })
  await expect(
    services.watch({ pluginKey: 'acme.channel', source: 'testchan', progress: 'thinking' })
  ).rejects.toThrow('snapshot failed')
  expect(setSourceProgress.mock.calls.map(([source, mode]) => [source, mode]).slice(-2)).toEqual([
    ['testchan', 'thinking'],
    ['testchan', 'off']
  ])
})
