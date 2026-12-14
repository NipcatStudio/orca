import { expect, it, vi } from 'vitest'
import {
  PLUGIN_HOST_API,
  PLUGIN_HOST_API_MINOR
} from '../../../../shared/plugins/workers/plugin-host-api'
import type { PluginHostMethodContext } from './plugin-host-method-bind'
import { PLUGIN_CHANNEL_HANDLERS } from './plugin-host-channel-method-bindings'

const BASE = {
  source: 'testchan',
  externalId: 'thread-1',
  deliveryId: 'delivery-1',
  botId: 'bot-1',
  agent: 'codex',
  prompt: 'hello'
}

function contextWith(start: (input: unknown) => Promise<unknown>): PluginHostMethodContext {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the start handler reads pluginId and channels.start only.
  return {
    pluginId: 'acme.channel',
    surface: 'worker',
    services: { channels: { start } },
    scope: { assertActive: () => {} }
  } as unknown as PluginHostMethodContext
}

it('gates topic launch overrides to host API 1.13 and validates them strictly', async () => {
  const spec = PLUGIN_HOST_API['channel.seam.start']
  expect(spec.paramsSince).toEqual({ agentOverride: 13, model: 13, effort: 13 })
  expect(PLUGIN_HOST_API_MINOR).toBe(13)
  expect(spec.params.safeParse(BASE).success).toBe(true)
  expect(spec.params.parse(BASE).agentOverride).toBeUndefined()
  for (const blank of ['', '   ']) {
    const parsed = spec.params.safeParse({
      ...BASE,
      agentOverride: blank,
      model: blank,
      effort: blank
    })
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data.agentOverride).toBeUndefined()
      expect(parsed.data.model).toBeUndefined()
      expect(parsed.data.effort).toBeUndefined()
    }
  }
  expect(
    spec.params.parse({
      ...BASE,
      agentOverride: 'claude',
      model: 'claude-opus-4-6',
      effort: 'high'
    })
  ).toMatchObject({ agentOverride: 'claude', model: 'claude-opus-4-6', effort: 'high' })
  expect(spec.params.safeParse({ ...BASE, agentOverride: 'not-an-agent' }).success).toBe(false)
  expect(spec.params.safeParse({ ...BASE, model: 'bad model' }).success).toBe(false)
  expect(spec.params.safeParse({ ...BASE, model: 'm'.repeat(129) }).success).toBe(false)
  expect(spec.params.safeParse({ ...BASE, effort: 'HIGH' }).success).toBe(false)
  expect(spec.params.safeParse({ ...BASE, effort: 'bogus' }).success).toBe(false)
  expect(spec.params.safeParse({ ...BASE, effort: 'e'.repeat(33) }).success).toBe(false)

  const start = vi.fn(async () => ({ outcome: 'started' as const }))
  const ctx = contextWith(start)
  const handler = PLUGIN_CHANNEL_HANDLERS['channel.seam.start']
  const plain = handler.prepare(BASE)
  expect(plain.ok).toBe(true)
  if (plain.ok) {
    await plain.execute(ctx)
  }
  expect(start).toHaveBeenLastCalledWith({
    pluginKey: 'acme.channel',
    source: 'testchan',
    externalId: 'thread-1',
    deliveryId: 'delivery-1',
    botId: 'bot-1',
    agent: 'codex',
    prompt: 'hello'
  })

  const overridden = handler.prepare({
    ...BASE,
    agentOverride: 'claude',
    model: 'claude-opus-4-6',
    effort: 'high'
  })
  expect(overridden.ok).toBe(true)
  if (overridden.ok) {
    await overridden.execute(ctx)
  }
  expect(start).toHaveBeenLastCalledWith(
    expect.objectContaining({
      agentOverride: 'claude',
      model: 'claude-opus-4-6',
      effort: 'high'
    })
  )
})
