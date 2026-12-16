import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { parseArgs } from '../arguments/args'
import { FLAG_HELP_TEXT } from '../discovery/flag-help-text'
import { main } from '../index'
import { BOT_LANE_COMMAND_SPECS } from '../specs/bot-lanes'

async function runSkillReference(name: string): Promise<string> {
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  const exitCode = process.exitCode
  try {
    await main(['skills', 'get', 'orca-cli', '--reference', name])
    return stdout.mock.calls.map(([chunk]) => String(chunk)).join('')
  } finally {
    stdout.mockRestore()
    process.exitCode = exitCode
  }
}

describe('orca-cli bot skill references', () => {
  it('serves github-pr and upstream split bot topic guides verbatim from bundled guides', async () => {
    for (const [name, expectedSnippets] of [
      ['github-pr', ['automations watch-pr', 'fix attempt <k> of 2']],
      ['automations', ['--once', 'github.workflow_finished']],
      ['bots', ['`slack`', '`google`', '`items`', '`takeover`', '`github-pr`']],
      ['takeover', ['bot create --offer', 'bot look-around set']]
    ] as const) {
      const source = readFileSync(
        resolve(__dirname, `guides/orca-cli/references/${name}.md`),
        'utf8'
      ).replace(/\r\n/g, '\n')
      const output = await runSkillReference(name)
      expect(output).toBe(source)
      for (const snippet of expectedSnippets) {
        expect(output).toContain(snippet)
      }
    }
  })

  it('registers --keep-chat-agent on bot lane create and --reset-if-changed on bot lane update as boolean flags', () => {
    const createSpec = BOT_LANE_COMMAND_SPECS.find(
      (spec) => spec.path.join(' ') === 'bot lane create'
    )
    const updateSpec = BOT_LANE_COMMAND_SPECS.find(
      (spec) => spec.path.join(' ') === 'bot lane update'
    )
    expect(createSpec?.allowedFlags).toContain('keep-chat-agent')
    expect(createSpec?.booleanFlags).toContain('keep-chat-agent')
    expect(updateSpec?.allowedFlags).toContain('reset-if-changed')
    expect(updateSpec?.booleanFlags).toContain('reset-if-changed')
    expect(FLAG_HELP_TEXT['keep-chat-agent']).toContain('--keep-chat-agent')
    expect(FLAG_HELP_TEXT['reset-if-changed']).toContain('--reset-if-changed')

    const commandPaths = BOT_LANE_COMMAND_SPECS.map((spec) => [...spec.path])
    const parsedCreate = parseArgs(
      [
        'bot',
        'lane',
        'create',
        '--slug',
        'ops',
        '--name',
        'Ops',
        '--purpose',
        'Run ops',
        '--keep-chat-agent',
        '--from-chat',
        'chat-1'
      ],
      commandPaths,
      BOT_LANE_COMMAND_SPECS
    )
    expect(parsedCreate.flags.get('keep-chat-agent')).toBe(true)
    expect(parsedCreate.flags.get('from-chat')).toBe('chat-1')

    const parsedUpdate = parseArgs(
      ['bot', 'lane', 'update', '--reset-if-changed', 'ops', '--agent', 'codex'],
      commandPaths,
      BOT_LANE_COMMAND_SPECS
    )
    expect(parsedUpdate.commandPath).toEqual(['bot', 'lane', 'update', 'ops'])
    expect(parsedUpdate.flags.get('reset-if-changed')).toBe(true)
    expect(parsedUpdate.flags.get('agent')).toBe('codex')
  })
})
