import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { main } from '../index'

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
})
