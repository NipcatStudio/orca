// A key the page can name must reach its catalog, or that string falls back to English on the page.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { build } from 'esbuild'
import {
  catalogKeyFilter,
  localeCatalogScopePlugin,
  readLocaleCatalogs,
  pageCatalogKeyEvidence,
  scopeLocaleCatalog
} from './mobile-web-locale-catalog-scope.mjs'

const tempDirs = []
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const CATALOG = {
  home: { title: 'Startseite', unused: 'Nie gezeigt' },
  settings: { notifications: { sound: 'Ton' } },
  items: { count_one: '{{count}} Eintrag', count_few: '{{count}} Einträge', count_other: 'viele' },
  rows: { done_one: 'eins', done_many: 'viele' },
  bots: { status: { idle: 'Bereit', busy: 'Beschäftigt' } }
}

function keepFor(literals, dynamicPrefixes = []) {
  return catalogKeyFilter({
    literals: new Set(literals),
    dynamicPrefixes: new Set(dynamicPrefixes)
  })
}

it('serves the same scoped mobile overlay to offline chunks and host catalog requests', async () => {
  const dir = join(process.cwd(), 'mobile/src/i18n/locales')
  const keep = keepFor(['bots.items.sync.title', 'bots.items.field.doneMeansLower'])
  const result = await build({
    entryPoints: [join(dir, 'zh.json')],
    bundle: true,
    write: false,
    format: 'esm',
    plugins: [localeCatalogScopePlugin(dir, keep)]
  })
  const chunk = await import(
    `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].contents).toString('base64')}`
  )
  const catalogs = await readLocaleCatalogs(dir, keep)
  const served = JSON.parse(catalogs.find(({ locale }) => locale === 'zh').bytes.toString())
  expect(served).toEqual({
    bots: { items: { sync: { title: '外部同步' }, field: { doneMeansLower: '完成标准' } } }
  })
  expect(chunk.default).toEqual(served)
})

describe('scopeLocaleCatalog', () => {
  it('keeps named keys and drops groups no key survives in', () => {
    expect(scopeLocaleCatalog(CATALOG, keepFor(['home.title']))).toEqual({
      home: { title: 'Startseite' }
    })
  })

  it('keeps every plural form, locale-only ones too, when the base key is named', () => {
    expect(scopeLocaleCatalog(CATALOG, keepFor(['items.count']))).toEqual({
      items: CATALOG.items
    })
  })

  it('keeps the whole family when one plural form is named', () => {
    expect(scopeLocaleCatalog(CATALOG, keepFor(['rows.done_one']))).toEqual({ rows: CATALOG.rows })
  })

  it('keeps keys under a dynamic `t(`prefix.${…}`)` head', () => {
    expect(scopeLocaleCatalog(CATALOG, keepFor([], ['bots.status.']))).toEqual({
      bots: CATALOG.bots
    })
  })
})

describe('pageCatalogKeyEvidence', () => {
  it('reads source modules in sorted order regardless of metafile input key order', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orca-mobile-web-catalog-scope-'))
    tempDirs.push(dir)
    await writeFile(join(dir, 'a.ts'), "t('alpha.one')\nt(`alpha.${name}`)\n")
    await writeFile(join(dir, 'b.ts'), "t('beta.two')\nt(`beta.${name}`)\n")
    const evidenceFor = (inputs) =>
      pageCatalogKeyEvidence(
        { inputs: Object.fromEntries(inputs.map((input) => [input, {}])) },
        dir
      )
    const forward = await evidenceFor(['a.ts', 'b.ts'])
    const reversed = await evidenceFor(['b.ts', 'a.ts'])
    expect([...forward.literals]).toEqual(['alpha.one', 'beta.two'])
    expect([...forward.dynamicPrefixes]).toEqual(['alpha.', 'beta.'])
    expect([...reversed.literals]).toEqual([...forward.literals])
    expect([...reversed.dynamicPrefixes]).toEqual([...forward.dynamicPrefixes])
  })
})
