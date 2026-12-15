// The effort names existing launch catalogs advertise; overrides outside this vocabulary are refused.
export const BOT_EFFORT_VALUES = [
  'off',
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'extra-high',
  'max',
  'ultra',
  'persistent',
  'auto',
  'default'
] as const

export type BotEffortValue = (typeof BOT_EFFORT_VALUES)[number]

export function isBotEffortValue(value: string): value is BotEffortValue {
  return BOT_EFFORT_VALUES.some((effort) => effort === value)
}
