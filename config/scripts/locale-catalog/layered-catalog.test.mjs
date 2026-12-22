import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { readCatalog, writeCatalog } from './layered-catalog.mjs'

it('round trips new English declarations and their CLDR translations outside upstream files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orca-locale-layers-'))
  try {
    const dir = join(root, 'locales')
    await mkdir(dir)
    const original = '{"bots":{"title":"Bots"},"empty":{}}\n'
    const english = join(dir, 'en.json')
    const russian = join(dir, 'ru.json')
    await writeFile(english, original)
    await writeFile(russian, original)
    await writeCatalog(english, {
      bots: { title: 'Bots', count_other: '{{count}} items' },
      empty: {}
    })
    await writeCatalog(russian, {
      bots: { title: 'Bots', count_few: '{{count}} элемента' },
      empty: {}
    })
    expect(await readFile(english, 'utf8')).toBe(original)
    expect(await readFile(russian, 'utf8')).toBe(original)
    expect(await readCatalog(russian)).toEqual({
      bots: { title: 'Bots', count_few: '{{count}} элемента' },
      empty: {}
    })
    await writeFile(russian, '{"bots":{"count_few":"conflict"}}')
    await expect(readCatalog(russian)).rejects.toThrow('bots.count_few')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
