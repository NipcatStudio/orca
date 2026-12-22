import { expect, it, vi } from 'vitest'
import { fieldName } from '../bots/items/bot-item-activity-words'
import { importBundledLocaleCatalog } from './bundled-locale-catalogs.web'
import { announceLocaleCatalog, publishPageLocaleCatalogLoader } from './locale-catalog-imports.web'
import { activateMobileUiLocale, subscribeMobileUiLanguage, translate } from './mobile-i18n'

vi.mock('./locale-catalog-imports', () => import('./locale-catalog-imports.web'))

it('replaces an older cached page catalog with the complete arriving generation', async () => {
  publishPageLocaleCatalogLoader(async () => ({
    bots: { items: { field: { doneMeans: '旧完成标准' }, sync: { title: '旧同步' } } }
  }))
  await activateMobileUiLocale('zh')
  expect(fieldName('doneMeans', translate)).toBe('旧完成标准')
  expect(fieldName('externalSync', translate)).toBe('旧同步')
  const next = await importBundledLocaleCatalog('zh')
  const updated = new Promise<void>((resolve) => {
    const stop = subscribeMobileUiLanguage(() => {
      stop()
      resolve()
    })
  })
  announceLocaleCatalog('zh', next)
  await updated
  expect(fieldName('doneMeans', translate)).toBe('完成标准')
  expect(fieldName('externalSync', translate)).toBe('外部同步')
})
