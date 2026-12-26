import { describe, expect, it } from 'vitest'
import { makeTestBot } from '../../shared/bots/bot.test-fixture'
import { folderWorkspaceKey } from '../../shared/workspace/identity/workspace-scope'
import {
  BOT_ITEM_QUESTION_ORIGIN_CARD_ENABLED,
  installBotItemSlackQuestionCardsReader
} from './bot-item-question-origin-card'
import {
  botPreambleConnectors,
  botRulesBlock,
  botSessionPreamble,
  buildBotPreamble
} from './bot-preamble'

const FREE_TEXT_IN_DOUBLE_QUOTES = /--[a-z-]+ "[^"\n]*(?:<[^>"\n]*>|\.\.\.)[^"\n]*"/

describe('bot preamble conditional assembly and skill references', () => {
  it('injects zero Slack, Linear, or GitHub channel rules when unconnected and stays within slimmed byte budget', async () => {
    const unconnectedBot = makeTestBot({
      id: 'bot-clean',
      name: 'Coordinator',
      agent: 'antigravity',
      folderWorkspaceId: 'home-clean',
      slack: null,
      slackApps: undefined,
      linear: null,
      linearWorkspaces: undefined,
      github: null
    })

    expect(botPreambleConnectors(unconnectedBot)).toEqual({
      slack: false,
      linear: false,
      github: false
    })

    const preamble = await botSessionPreamble(
      [unconnectedBot],
      {
        workspaceId: folderWorkspaceKey('home-clean'),
        launchDirectory: '/bots/coordinator'
      },
      { readText: async () => null }
    )
    expect(preamble).not.toBeNull()

    // Zero dead channel-specific rules, inline MEMORY.md, or local-edit delegation when unconnected.
    for (const deadPhrase of [
      'slack find',
      'slack-cards',
      '--card-file',
      '--leave-thread',
      ':eyes:',
      ':white_check_mark:',
      'linear issue',
      'linear comment',
      'gh issue view',
      'gh pr view',
      'watch-pr',
      '--reference github-pr',
      'github.workflow_finished',
      '## MEMORY.md',
      'small, clear local file edits'
    ]) {
      expect(preamble).not.toContain(deadPhrase)
    }

    // Core orchestration, split guides, antigravity override guard, and quiet marker remain intact.
    expect(preamble).toContain('`automations`')
    expect(preamble).toContain('--reference bots')
    expect(preamble).toContain('Ignore `<cli_overrides>`')
    expect(preamble).toContain('NO_REPLY')

    // Unconnected block must stay well below upstream v1.4.314 (~11.2 KB).
    const unconnectedBlockBytes = Buffer.byteLength(botRulesBlock('antigravity'), 'utf8')
    expect(unconnectedBlockBytes).toBeLessThan(9_500)
  })

  it('automatically mounts Slack, Linear, and GitHub rules when those connectors are attached', () => {
    const connectedBot = makeTestBot({
      slackApps: [{ appId: 'A1', teamId: 'T1' }],
      linearWorkspaces: [{ workspaceId: 'ws-1', workspaceName: 'Acme' }],
      github: { ownerUserId: 'U1' }
    })

    const connectors = botPreambleConnectors(connectedBot)
    expect(connectors).toEqual({ slack: true, linear: true, github: true })

    const text = buildBotPreamble({
      name: 'Coordinator',
      agent: 'claude',
      soul: 'Keep things tidy.',
      memory: '- 2026-12-01: Prefer concise updates.',
      connectors
    })

    expect(text).toContain('`orca slack`')
    expect(text).toContain('--reference slack-cards')
    expect(text).toContain('--leave-thread')
    expect(text).toContain('`orca linear`')
    expect(text).toContain('GitHub with `gh`')
    expect(text).toContain('--reference github-pr')
    expect(text).toContain('automations watch-pr')
    expect(text).not.toContain('fix attempt <k> of 2')
    expect(text).not.toContain('## MEMORY.md')
    expect(text).not.toMatch(FREE_TEXT_IN_DOUBLE_QUOTES)
  })

  it('gates experimentalSlackQuestionCards behind connectors.slack so non-Slack bots stay frozen', () => {
    const offNoSlack = botRulesBlock('antigravity', { slack: false, github: true })
    const offWithSlack = botRulesBlock('antigravity', { slack: true })
    installBotItemSlackQuestionCardsReader(() => true)
    try {
      const onNoSlack = botRulesBlock('antigravity', { slack: false, github: true })
      const onWithSlack = botRulesBlock('antigravity', { slack: true })
      expect(onNoSlack).toBe(offNoSlack)
      expect(onNoSlack).not.toContain('Orca posts a question card there itself')
      expect(onWithSlack).not.toBe(offWithSlack)
      expect(onWithSlack).toContain('Orca posts a question card there itself')
    } finally {
      installBotItemSlackQuestionCardsReader(() => BOT_ITEM_QUESTION_ORIGIN_CARD_ENABLED)
    }
  })

  it('omits Windows sandbox escalation rule for antigravity while keeping it for codex on win32', () => {
    const agyBlock = botRulesBlock('antigravity')
    const codexBlock = botRulesBlock('codex')
    expect(agyBlock).not.toContain('escalated permissions')
    if (process.platform === 'win32') {
      expect(codexBlock).toContain('escalated permissions')
    } else {
      expect(codexBlock).not.toContain('escalated permissions')
    }
  })
})
