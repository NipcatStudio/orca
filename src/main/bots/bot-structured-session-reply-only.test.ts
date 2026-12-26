import { expect, it, vi } from 'vitest'
import type { AgentJournalMessageItem } from '../../shared/agent-session/journal/agent-session-journal-types'
import { botStructuredSessionWiring, isolatedReplyContext } from './bot-structured-session-wiring'
import { createBotTurnContext } from './bot-turn-context'
import { HELD_BOT_RULES } from './bot-turn-rules.test-fixture'

it('keeps raw home snapshots out of both reply-only delivery paths without changing ordinary chat', async () => {
  const memory = '- 2026-01-01 Private fixture note'
  const context = createBotTurnContext({
    readText: async (path) => (path.endsWith('MEMORY.md') ? memory : ''),
    replaceText: async () => {
      throw new Error('unexpected write')
    },
    writeText: async () => {
      throw new Error('unexpected write')
    }
  })
  for (const id of ['tidy', 'chat']) {
    context.launched(
      id,
      'bot',
      'fixture',
      { soul: '', memory },
      true,
      HELD_BOT_RULES,
      false,
      undefined,
      { memoryDelivered: false }
    )
  }
  const turns = isolatedReplyContext(context, (id) => id === 'tidy')
  const message: AgentJournalMessageItem = {
    kind: 'message',
    role: 'user',
    blocks: [{ type: 'text', text: 'Filtered prompt' }]
  }
  expect(await turns.launchUpdate?.('tidy', message)).toBeNull()
  expect(await turns.plan('tidy', message)).toBeNull()
  expect((await turns.launchUpdate?.('chat', message))?.text).toContain(memory)
  expect((await turns.plan('chat', message))?.text).toContain(memory)
})

it('clears work-note dedup memo on compacted, onContextCleared, onProviderSwitched, fresh launch, unrun, and providerDisconnected', async () => {
  const clearTurnNoteMemo = vi.fn()
  const bot = {
    id: 'bot-1',
    name: 'Bot',
    agent: 'claude',
    folderWorkspaceId: 'ws',
    shares: []
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only memo-invalidation wiring paths are exercised.
  const wiring = botStructuredSessionWiring({
    store: () => ({ getRepos: () => [], getBots: () => [bot] }),
    bots: {
      endFirstRun: async () => undefined,
      memory: {
        started: () => undefined,
        recorded: () => undefined,
        wrote: () => undefined,
        version: () => 0
      },
      setHome: async () => undefined,
      homeCleared: async () => undefined
    },
    chats: { rows: async () => [] },
    work: {
      turnNote: async () => null,
      handedOver: () => undefined,
      turnEnded: () => undefined,
      clearTurnNoteMemo
    },
    lookAround: {
      botOfLook: () => null,
      botOfTidyUp: () => null,
      lookTurnIsQuiet: () => false
    },
    turnReplied: () => undefined,
    sessionHost: {
      getRecord: () => null
    }
  } as never)

  wiring.turnContext.compacted?.('s-compact')
  expect(clearTurnNoteMemo).toHaveBeenCalledWith('s-compact')

  clearTurnNoteMemo.mockClear()
  await wiring.onContextCleared(
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: onContextCleared reads only sessionId and location.workspaceId.
    { sessionId: 's-clear', location: { workspaceId: 'ws' } } as never,
    1_000
  )
  expect(clearTurnNoteMemo).toHaveBeenCalledWith('s-clear')

  clearTurnNoteMemo.mockClear()
  await wiring.onProviderSwitched(
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: onProviderSwitched reads only sessionId, provider, and location.workspaceId.
    { sessionId: 's-switch', provider: 'codex', location: { workspaceId: 'ws' } } as never,
    'claude'
  )
  expect(clearTurnNoteMemo).toHaveBeenCalledWith('s-switch')

  clearTurnNoteMemo.mockClear()
  await wiring.resolveSessionInstructions(
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: fresh launch check reads only sessionId, providerHandleChain, and location.
    {
      sessionId: 's-fresh',
      provider: 'claude',
      providerHandleChain: [],
      location: { workspaceId: 'ws' }
    } as never,
    '.',
    null,
    false
  )
  expect(clearTurnNoteMemo).toHaveBeenCalledWith('s-fresh')

  clearTurnNoteMemo.mockClear()
  await wiring.resolveSessionInstructions(
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: resumed launch check reads only sessionId, providerHandleChain, and location.
    {
      sessionId: 's-resumed',
      provider: 'claude',
      providerHandleChain: [{ handle: 'h1' }],
      location: { workspaceId: 'ws' }
    } as never,
    '.',
    null,
    false
  )
  expect(clearTurnNoteMemo).not.toHaveBeenCalled()

  clearTurnNoteMemo.mockClear()
  wiring.turnContext.unrun?.('s-unrun', 'msg-1')
  expect(clearTurnNoteMemo).toHaveBeenCalledWith('s-unrun')

  clearTurnNoteMemo.mockClear()
  wiring.turnContext.providerDisconnected?.('s-disc')
  expect(clearTurnNoteMemo).toHaveBeenCalledWith('s-disc')
})
