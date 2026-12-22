import { expect, it } from 'vitest'
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { memoryFiles, memoryFilesText } from './bot-memory-tidy-up-files'

it('prioritizes recently modified topics and samples their heads and tails within both budgets', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'tidy-fixture-'))
  try {
    const dir = join(folder, 'memory')
    await mkdir(dir)
    for (const [index, name] of ['alpha', 'beta', 'delta', 'gamma', 'zeta'].entries()) {
      const path = join(dir, `${name}.md`)
      await writeFile(path, `# ${name}\n${'old entry\n'.repeat(2000)}latest ${name} 😀\n`)
      await utimes(path, 1_000 + index, 1_000 + index)
    }
    const files = await memoryFiles(folder)
    expect(files.slice(0, 4).map(({ name }) => name)).toEqual(['zeta', 'gamma', 'delta', 'beta'])
    expect(files.every(({ text }) => text.length <= 3_000)).toBe(true)
    expect(files.reduce((sum, file) => sum + file.text.length, 0)).toBeLessThanOrEqual(12_000)
    expect(files[0].text).toContain('# zeta')
    expect(files[0].text).toContain('latest zeta 😀')
    const output = memoryFilesText(files).topics
    expect(output.length).toBeLessThanOrEqual(12_000)
    expect(output).toContain('latest zeta 😀')
    expect(output.match(/\n…\n/g)).toHaveLength(4)
    expect(output.endsWith('latest beta 😀')).toBe(true)
    expect(output.indexOf('latest zeta')).toBeLessThan(output.indexOf('latest beta'))
    await utimes(join(dir, 'alpha.md'), 1004, 1004)
    expect((await memoryFiles(folder)).slice(0, 2).map(({ name }) => name)).toEqual([
      'alpha',
      'zeta'
    ])
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

it('keeps a complete trailing line and never splits UTF-16 pairs at either cut', () => {
  const { topics, archive } = memoryFilesText([
    { name: 'notes', text: `#${'😀'.repeat(4000)}\nrecent` },
    { name: 'archive', text: `early${'😀'.repeat(4000)}last!` }
  ])
  expect(topics).toContain('…\nrecent')
  expect(archive.endsWith('last!')).toBe(true)
  expect(archive.length).toBeLessThanOrEqual(6000)
  expect(Buffer.from(topics + archive).toString()).toBe(topics + archive)
})
