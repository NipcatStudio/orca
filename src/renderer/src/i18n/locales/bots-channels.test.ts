import { describe, expect, it } from 'vitest'
import en from './en.json'
import zh from './zh.json'
import zhHant from './zh-Hant.json'

const flatten = (value: Record<string, unknown>, prefix = ''): Record<string, string> =>
  Object.entries(value).reduce<Record<string, string>>((entries, [key, child]) => {
    const path = prefix ? `${prefix}.${key}` : key
    return typeof child === 'string'
      ? { ...entries, [path]: child }
      : { ...entries, ...flatten(child as Record<string, unknown>, path) }
  }, {})

describe('bots.channels locale catalogs', () => {
  const source = flatten(en.bots.channels as Record<string, unknown>)

  it.each(['zh', 'zh-Hant'])('translates every bots.channels key in %s', (locale) => {
    const catalog = flatten(
      (locale === 'zh' ? zh : zhHant).bots.channels as Record<string, unknown>
    )
    expect(Object.keys(catalog).sort()).toEqual(Object.keys(source).sort())
    for (const [key, text] of Object.entries(catalog)) {
      expect(text.trim(), key).not.toBe('')
      expect(text, key).not.toBe(source[key])
    }
  })
})
