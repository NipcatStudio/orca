import { BOT_WORK_CHOICE_DEFAULTS } from '#shared/bots/settings/bot-work-choices'
import { describe, expect, it } from 'vitest'
import { folderWorkspaceKey } from '#shared/workspace/identity/workspace-scope'
import { makeTestBot } from './core/bot.test-fixture'
import { botRulesBlock } from './turns/bot-preamble'
import { botSessionInstructions } from './chats/bot-session-instructions'
import { createBotTurnContext } from './turns/bot-turn-context'
import {
  botLaunchedTurnRules,
  botRulesKey,
  withBotRulesUpdate
} from './turns/bot-turn-rules-update'
import { TAKEN } from './turns/bot-turn-rules.test-fixture'

// Old layout: Tools before SOUL.md, and Rules after MEMORY.md with the old worker-follow-up rule.
const OLD_LAYOUT_RULES_BLOCK = [
  '## Tools',
  '',
  '- List projects with `orca repo list`.',
  '',
  '## Rules',
  '',
  '- When Orca notes a worker for this conversation, send follow-ups on that work to it.'
].join('\n')

describe('bot turn rules update across preamble layouts', () => {
  it('replaces both old Tools and Rules sections for a chat resumed from the old layout', () => {
    const oldReceipt = botRulesKey({ block: OLD_LAYOUT_RULES_BLOCK, name: 'Scout' })
    const newBlock = botRulesBlock('claude')
    let rules = botLaunchedTurnRules({
      block: newBlock,
      name: 'Scout',
      delivered: false,
      recorded: oldReceipt,
      rebuilt: false
    })

    const update = withBotRulesUpdate(rules, oldReceipt, null, (next) => {
      rules = next
    })

    expect(update).not.toBeNull()
    expect(update?.instructionsKey).toBe(botRulesKey({ block: newBlock, name: 'Scout' }))
    expect(update?.instructionsKey).not.toBe(oldReceipt)
    // Header explicitly supersedes old-layout Tools + Rules sections (where Rules sat after MEMORY.md),
    // not just text before SOUL.md, while keeping SOUL.md, MEMORY.md and the request intact.
    const header = update?.text.split('\n\n')[0] ?? ''
    expect(header).toContain('Tools and Rules')
    expect(header).toContain('everything before SOUL.md')
    expect(header).toContain('SOUL.md, MEMORY.md')
    expect(update?.text).toContain(newBlock)

    // Recording the receipt stops the update from resending on the next turn.
    update?.given(TAKEN)
    const nextTurn = withBotRulesUpdate(rules, rules.recorded, null, (next) => {
      rules = next
    })
    expect(nextTurn).toBeNull()
  })

  it('delivers the 4 wake-only lines on the next turn after an unconnected bot connects Slack', async () => {
    const memFs = {
      readText: async () => null,
      replaceText: async () => true,
      writeText: async () => true
    }
    const currentBot = makeTestBot({
      id: 'b1',
      name: 'Scout',
      agent: 'claude',
      folderWorkspaceId: 'home-b1'
    })
    const turnContext = createBotTurnContext(
      memFs,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => ({ ...currentBot, choices: BOT_WORK_CHOICE_DEFAULTS })
    )
    const sessionId = 'sess-connect-slack'
    const preamble = await botSessionInstructions(
      turnContext,
      [{ ...currentBot, choices: BOT_WORK_CHOICE_DEFAULTS }],
      {
        sessionId,
        provider: 'claude',
        location: { workspaceId: folderWorkspaceKey('home-b1') },
        providerHandleChain: [],
        instructionsEachStart: false
      },
      '/tmp/bot-home',
      null,
      memFs
    )
    const hiddenNeedles = [
      "Where you were woken (the Slack thread Orca's note names)",
      '- Slack: `orca slack`,',
      'Where woken: `orca bot reply --text',
      'Leave a Slack thread (`orca bot reply --leave-thread`)'
    ]
    for (const needle of hiddenNeedles) {
      expect(preamble).not.toContain(needle)
    }

    const launchedKey = turnContext.launchedInstructions?.(sessionId)?.key
    expect(launchedKey).toBeTruthy()
    const msg = {
      kind: 'message' as const,
      role: 'user' as const,
      blocks: [{ type: 'text' as const, text: 'hello' }]
    }
    expect(await turnContext.plan(sessionId, msg, launchedKey)).toBeNull()

    const slack = { teamId: 'T1', appId: 'A1' }
    currentBot.slack = slack
    currentBot.slackApps = [slack]

    const update = await turnContext.plan(sessionId, msg, launchedKey)
    expect(update).not.toBeNull()
    expect(update?.text).toContain('[Orca rules update:')
    for (const needle of hiddenNeedles) {
      expect(update?.text).toContain(needle)
    }
    expect(update?.instructionsKey).toBe(
      botRulesKey({
        block: botRulesBlock('claude', { ...currentBot, choices: BOT_WORK_CHOICE_DEFAULTS }),
        name: currentBot.name
      })
    )

    update?.given(TAKEN)
    expect(await turnContext.plan(sessionId, msg, update?.instructionsKey)).toBeNull()
  })

  it('keeps the Lane charter on plan.standing.rest during compaction/recovery', async () => {
    const { withBotRulesUpdate, botRulesKey } = await import('./turns/bot-turn-rules-update')
    const rules = {
      name: 'Scout',
      block: '## Rules\nBe concise.',
      lane: {
        id: 'lane-1',
        botId: 'b1',
        homeOf: 'owner' as const,
        slug: 'release',
        name: 'Release',
        purpose: 'Release checks',
        charter: 'Focus strictly on release checks.',
        charterRevision: 2,
        currentChatId: 'chat-1',
        state: 'active' as const,
        sortOrder: 0,
        version: 1,
        createdAt: 0,
        updatedAt: 0
      },
      held: null,
      recorded: null,
      rebuilt: false
    }
    const kept: { held: string | null; recorded: string | null }[] = []
    const plan = {
      text: 'pending message',
      standing: { text: 'first block', rest: 'standing context' },
      given: () => {}
    }
    const next = withBotRulesUpdate(rules, undefined, plan, (updated) => kept.push(updated))
    expect(next?.text).toContain('## Lane Charter (Release / release)')
    expect(next?.text).toContain('Focus strictly on release checks.')
    expect(next?.standing?.rest).toContain('## Lane Charter (Release / release)')
    expect(next?.standing?.rest).toContain('Focus strictly on release checks.')
    expect(next?.standing?.rest).toContain('standing context')
    expect(next?.instructionsKey).toBe(botRulesKey(rules))
    next?.given(TAKEN)
    expect(kept.at(-1)?.recorded).toBe(botRulesKey(rules))
  })
})
