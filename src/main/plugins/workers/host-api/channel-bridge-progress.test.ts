import { expect, it, vi } from 'vitest'
import {
  PLUGIN_HOST_API,
  PLUGIN_HOST_API_MINOR
} from '../../../../shared/plugins/workers/plugin-host-api'
import type { PluginHostMethodContext } from './plugin-host-method-bind'
import { PLUGIN_CHANNEL_BRIDGE_HANDLERS } from './plugin-host-channel-bridge-method-bindings'

function contextWith(watch: (input: unknown) => Promise<void>): PluginHostMethodContext {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the watch handler reads pluginId and channels.watch only.
  return {
    pluginId: 'acme.channel',
    surface: 'worker',
    services: { channels: { watch } },
    scope: { assertActive: () => {} }
  } as unknown as PluginHostMethodContext
}

it('gates progress to host API 1.13 and keeps old plugins without it working', async () => {
  const spec = PLUGIN_HOST_API['channel.seam.watch']
  expect(spec.paramsSince).toEqual({ progress: 13 })
  expect(PLUGIN_HOST_API_MINOR).toBe(13)
  expect(spec.params.safeParse({ source: 'testchan' }).success).toBe(true)
  expect(spec.params.parse({ source: 'testchan' }).progress).toBeUndefined()
  expect(spec.params.parse({ source: 'testchan', progress: 'status' }).progress).toBe('status')
  expect(spec.params.parse({ source: 'testchan', progress: 'thinking' }).progress).toBe('thinking')
  expect(spec.params.safeParse({ source: 'testchan', progress: 'off' }).success).toBe(false)
  expect(
    PLUGIN_HOST_API['channel.seam.unwatch'].params.safeParse({
      source: 'testchan',
      progress: 'thinking'
    }).success
  ).toBe(false)

  const watch = vi.fn(async () => {})
  const ctx = contextWith(watch)
  const handler = PLUGIN_CHANNEL_BRIDGE_HANDLERS['channel.seam.watch']
  const oldCall = handler.prepare({ source: 'testchan' })
  expect(oldCall.ok).toBe(true)
  if (oldCall.ok) {
    await oldCall.execute(ctx)
  }
  expect(watch).toHaveBeenLastCalledWith({ pluginKey: 'acme.channel', source: 'testchan' })

  const newCall = handler.prepare({ source: 'testchan', progress: 'thinking' })
  expect(newCall.ok).toBe(true)
  if (newCall.ok) {
    await newCall.execute(ctx)
  }
  expect(watch).toHaveBeenLastCalledWith({
    pluginKey: 'acme.channel',
    source: 'testchan',
    progress: 'thinking'
  })
})
