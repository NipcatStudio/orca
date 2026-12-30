import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { readMainCatalog } from '../../build-plugins/main-locale-subset.ts'
import { readCatalog } from './layered-catalog.mjs'
import { unregisteredWebOverlays } from '../localization/catalog-validation/verify-mobile-localization.mjs'
import { readCatalogEnglish } from '../localization/source-extraction/localization-coded-copy-rules.mjs'

async function catalogRoot({ onTestFinished }) {
  const root = await mkdtemp(join(tmpdir(), 'orca-overlay-consumers-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  return root
}

it('loads a new main locale without an overlay, but rejects a broken overlay', async (context) => {
  const root = await catalogRoot(context)
  await mkdir(join(root, 'locales'))
  const file = join(root, 'locales', 'it.json')
  await writeFile(file, '{"title":"Titolo"}')
  expect(await readMainCatalog(file)).toEqual({ title: 'Titolo' })
  await mkdir(join(root, 'nipcat-overlays'))
  await writeFile(join(root, 'nipcat-overlays', 'it.json'), '{')
  await expect(readMainCatalog(file)).rejects.toThrow(SyntaxError)
})

it('requires real web imports of non-English overlays, not comments or base imports', async (context) => {
  const root = await catalogRoot(context)
  const dir = join(root, 'mobile/src/i18n')
  await mkdir(join(dir, 'nipcat-overlays'), { recursive: true })
  for (const name of ['en', 'en-runtime-required', 'zh', 'zh-Hant']) {
    await writeFile(join(dir, 'nipcat-overlays', `${name}.json`), '{}')
  }
  await writeFile(
    join(dir, 'bundled-locale-catalogs.web.ts'),
    [
      "import('./locales/zh-Hant.json')",
      "// import('./nipcat-overlays/zh-Hant.json')",
      "import('./nipcat-overlays/zh.json')"
    ].join('\n')
  )
  expect(await unregisteredWebOverlays(root)).toEqual(['zh-Hant.json'])
})

it('includes overlay-only English data in coverage with identical whitespace normalization', async (context) => {
  const root = await catalogRoot(context)
  const dir = join(root, 'src/renderer/src/i18n')
  const overlayDir = join(root, 'src/shared/i18n/nipcat-overlays')
  await mkdir(join(dir, 'locales'), { recursive: true })
  await mkdir(overlayDir, { recursive: true })
  await writeFile(join(dir, 'locales/en.json'), '{"bots":{"title":"Bots"}}')
  await writeFile(join(overlayDir, 'en.json'), '{"bots":{"detail":" Extra   detail "}}')
  expect(await readCatalogEnglish(root)).toEqual(new Set(['Bots', 'Extra detail']))
})

it('merges relocated en-runtime-required overlay for src/renderer/src/i18n', async (context) => {
  const root = await catalogRoot(context)
  const dir = join(root, 'src/renderer/src/i18n')
  const overlayDir = join(root, 'src/shared/i18n/nipcat-overlays')
  await mkdir(dir, { recursive: true })
  await mkdir(overlayDir, { recursive: true })
  const runtimeFile = join(dir, 'en-runtime-required.json')
  await writeFile(runtimeFile, '{"bots":{"title":"Bots"}}')
  await writeFile(join(overlayDir, 'en-runtime-required.json'), '{"bots":{"lane":"Lane"}}')
  expect(await readCatalog(runtimeFile)).toEqual({ bots: { title: 'Bots', lane: 'Lane' } })
})
