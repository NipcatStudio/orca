import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { BOT_AGENTS } from '#shared/bots/core/bot-agents'
import { makeTestBot } from '#shared/bots/core/bot.test-fixture'
import {
  createRestTestRig,
  type RestTestRig
} from '../native-chat/agent-session-wire/host/testing/structured-agent-session-rest-test-rig.test-fixture'
import {
  HOST_TEST_LOCATION,
  HOST_TEST_NOW
} from '../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import { setStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { startBotSession } from './chats/bot-chat-session'
import {
  botEffectiveLaunchOptions,
  botSessionOverridesRefusal,
  botWithSessionOverrides
} from './chats/bot-start-options'

let rig: RestTestRig | undefined

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: HOST_TEST_NOW })
})

afterEach(async () => {
  vi.useRealTimers()
  setStructuredAgentSessionHost(null)
  await rig?.dispose()
  rig = undefined
})

async function bots() {
  const running = await createRestTestRig()
  rig = running
  setStructuredAgentSessionHost(running.host)
  const intents: string[] = []
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a bot conversation's start reads only these.
  const runtime = {
    parts: {
      chatHost: {
        ensureStructuredAgentSessionHost: async () => {},
        resolveStructuredAgentSessionCreateIntent: async ({
          envelope,
          agent
        }: {
          envelope: { sessionId: string }
          agent: 'claude' | 'codex'
        }) => {
          intents.push(agent)
          return {
            envelope,
            location: HOST_TEST_LOCATION,
            provider: agent,
            agent,
            accountHome:
              agent === 'claude'
                ? { variable: 'CLAUDE_CONFIG_DIR', path: '/home/dev/.claude' }
                : { variable: 'CODEX_HOME', path: '/home/dev/.codex' },
            runtimeKind: 'native'
          }
        }
      },
      host: {
        requireStore: () => ({ getSettings: () => ({}) })
      },
      orchestration: {
        getOrchestrationDb: () => ({
          botConversationActsFor: { recordBotConversationActsFor: () => {} }
        })
      }
    }
  } as unknown as OrcaRuntimeService
  return { running, runtime, intents }
}

it('inherits the Bot defaults when every launch override is blank', () => {
  const bot = makeTestBot({
    agent: 'codex',
    launch: { model: 'gpt-5.4', options: { effort: 'low' } }
  })
  expect(botWithSessionOverrides(bot, undefined)).toBe(bot)
  expect(botWithSessionOverrides(bot, { agent: ' ', model: '', effort: ' ' })).toBe(bot)
  expect(
    botWithSessionOverrides(bot, { agent: 'codex', model: 'gpt-5.5', effort: 'high' }).launch
  ).toEqual({ model: 'gpt-5.5', options: { effort: 'high' } })
})

it('keeps the saved effort for a dynamically configured model without overrides', () => {
  const bot = makeTestBot({
    agent: 'opencode',
    launch: { model: 'custom/model-x', options: { effort: 'high' } }
  })
  for (const overrides of [undefined, { agent: ' ', model: '', effort: '\t' }]) {
    const effective = botWithSessionOverrides(bot, overrides)
    expect(
      botEffectiveLaunchOptions({ nativeChatSessionOptions: {}, agentLaunchChoices: {} }, effective)
    ).toMatchObject({
      model: 'custom/model-x',
      effort: 'high'
    })
  }
})

it('refuses bogus effort and filters inherited options the new model cannot run', () => {
  for (const agent of BOT_AGENTS) {
    const bot = makeTestBot({ agent })
    expect(botSessionOverridesRefusal(bot, { model: 'custom/model-x', effort: 'bogus' })).toBe(
      'invalid_effort'
    )
    const effective = botWithSessionOverrides(bot, { model: 'custom/model-x', effort: 'bogus' })
    expect(effective.launch?.options?.effort).toBeUndefined()
    expect(
      botEffectiveLaunchOptions({ nativeChatSessionOptions: {}, agentLaunchChoices: {} }, effective)
        .effort
    ).toBeUndefined()
  }
  const claude = makeTestBot({ agent: 'claude' })
  expect(botSessionOverridesRefusal(claude, { model: 'claude-opus-4-6', effort: 'bogus' })).toBe(
    'invalid_effort'
  )
  expect(
    botSessionOverridesRefusal(claude, { model: 'claude-opus-4-6', effort: 'high' })
  ).toBeNull()
  expect(
    botWithSessionOverrides(claude, { model: 'claude-opus-4-6', effort: 'high' }).launch
  ).toEqual({ model: 'claude-opus-4-6', options: { effort: 'high' } })
  const codex = makeTestBot({
    agent: 'codex',
    launch: { model: 'gpt-5.6-sol', options: { effort: 'ultra' } }
  })
  expect(botWithSessionOverrides(codex, { model: 'gpt-5.5' }).launch).toEqual({
    model: 'gpt-5.5'
  })
})

it('passes agent, model and effort overrides into the new topic session launch', async () => {
  const { running, runtime, intents } = await bots()
  const bot = makeTestBot({
    agent: 'codex',
    launch: { model: 'gpt-5.4', options: { effort: 'low' } }
  })
  const plain = await startBotSession(runtime, bot, { background: true })
  expect(intents.at(-1)).toBe('codex')
  expect(running.store.getRecord(plain)?.options).toMatchObject({
    model: 'gpt-5.4',
    effort: 'low'
  })
  const configured = botWithSessionOverrides(bot, {
    agent: 'claude',
    model: 'claude-opus-4-6',
    effort: 'high'
  })
  expect(configured.agent).toBe('claude')
  const overridden = await startBotSession(runtime, configured, { background: true })
  expect(intents.at(-1)).toBe('claude')
  const record = running.store.getRecord(overridden)
  expect(record?.provider).toBe('claude')
  expect(record?.options).toMatchObject({ model: 'claude-opus-4-6', effort: 'high' })
})
