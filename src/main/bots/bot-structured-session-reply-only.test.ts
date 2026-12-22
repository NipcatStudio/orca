import { expect, it } from 'vitest'
import type { AgentJournalMessageItem } from '#shared/agent-session/journal/agent-session-journal-types'
import { isolatedReplyContext } from './chats/bot-structured-session-wiring'
import { createBotTurnContext } from './turns/bot-turn-context'
import { HELD_BOT_RULES } from './turns/bot-turn-rules.test-fixture'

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
