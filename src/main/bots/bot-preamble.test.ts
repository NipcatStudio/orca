import { describe, expect, it } from 'vitest'
import { makeTestBot } from '../../shared/bots/bot.test-fixture'
import { folderWorkspaceKey } from '../../shared/workspace/identity/workspace-scope'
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

    // Zero dead channel-specific rules when connectors are absent.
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
      'github.workflow_finished'
    ]) {
      expect(preamble).not.toContain(deadPhrase)
    }

    // Core orchestration, single-line pointers, and quiet marker remain intact.
    expect(preamble).toContain('skills get orca-cli --reference workflow-wait')
    expect(preamble).toContain('skills get orca-cli --reference automations')
    expect(preamble).toContain('NO_REPLY')

    // Pre-Wave-1 static Tools + Rules baseline was ~31.9 KB; unconnected block must stay < 14 KB (>55% cut).
    const unconnectedBlockBytes = Buffer.byteLength(botRulesBlock('antigravity'), 'utf8')
    expect(unconnectedBlockBytes).toBeLessThan(14_000)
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

    expect(text).toContain('slack find')
    expect(text).toContain('--reference slack-cards')
    expect(text).toContain('--leave-thread')
    expect(text).toContain('linear issue <ID>')
    expect(text).toContain('gh pr view')
    expect(text).toContain('--reference github-pr')
    expect(text).toContain('automations watch-pr')
    expect(text).not.toContain('## MEMORY.md')
    expect(text).not.toContain('Prefer concise updates.')
    expect(text).not.toMatch(FREE_TEXT_IN_DOUBLE_QUOTES)
  })
})
