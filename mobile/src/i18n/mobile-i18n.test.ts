import { expect, it } from 'vitest'
import { activateMobileUiLocale, getMobileUiLocale, translate } from './mobile-i18n'
import { fieldName } from '../bots/items/bot-item-activity-words'

it("picks a missing key's English default by the English plural rule in another language", async () => {
  await activateMobileUiLocale('ru')
  expect(getMobileUiLocale()).toBe('ru')
  const lines = (count: number): string =>
    translate('test.missingPlural', '{{count}} lines', {
      count,
      defaultValue_one: '{{count}} line'
    })
  expect(lines(1)).toBe('1 line')
  // 21 is "one" in Russian.
  expect(lines(21)).toBe('21 lines')
})

it('keeps mobile activity copy and sync labels together in the lazy native catalog', async () => {
  await activateMobileUiLocale('zh')
  expect(fieldName('doneMeans', translate)).toBe('完成标准')
  expect(fieldName('externalSync', translate)).toBe('外部同步')
  await activateMobileUiLocale('en')
  expect(fieldName('doneMeans', translate)).toBe('done means')
})
