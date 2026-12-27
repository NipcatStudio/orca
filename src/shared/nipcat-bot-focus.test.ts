import { describe, expect, it } from 'vitest'
import { isNipcatBotFocusEnabled, NIPCAT_BOT_FOCUS_DEFAULT } from './nipcat-bot-focus'

describe('isNipcatBotFocusEnabled', () => {
  it('defaults to ON when absent, null, or undefined', () => {
    expect(NIPCAT_BOT_FOCUS_DEFAULT).toBe(true)
    expect(isNipcatBotFocusEnabled(undefined)).toBe(true)
    expect(isNipcatBotFocusEnabled(null)).toBe(true)
    expect(isNipcatBotFocusEnabled({})).toBe(true)
  })

  it('respects explicit true and false values', () => {
    expect(isNipcatBotFocusEnabled({ nipcatBotFocusEnabled: true })).toBe(true)
    expect(isNipcatBotFocusEnabled({ nipcatBotFocusEnabled: false })).toBe(false)
  })
})
