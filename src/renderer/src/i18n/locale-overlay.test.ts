import { expect, it } from 'vitest'
import { i18n, loadRendererUiLanguage, translate } from './i18n'

it('loads complete sibling branches through explicit and backend locale requests', async () => {
  expect(translate('bots.lanes.workerCount', 'missing', { count: 2 })).toBe('2 workers')
  expect(i18n.hasResourceBundle('de', 'translation')).toBe(false)
  await Promise.all([loadRendererUiLanguage('de'), i18n.loadLanguages('de')])
  expect(i18n.getResource('de', 'translation', 'bots.items.field.doneMeans')).toBe(
    'Abschlusskriterium'
  )
  expect(i18n.getResource('de', 'translation', 'bots.items.originalChat')).toBe(
    'Ursprünglicher Chat'
  )
})
