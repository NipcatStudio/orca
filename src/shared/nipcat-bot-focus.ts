export type NipcatBotFocusSettings = {
  /** Nipcat Bot focus mode, on by default unless explicitly disabled (`false`). */
  nipcatBotFocusEnabled?: boolean
}

export const NIPCAT_BOT_FOCUS_DEFAULT = true

export function isNipcatBotFocusEnabled(
  settings: NipcatBotFocusSettings | null | undefined
): boolean {
  return settings?.nipcatBotFocusEnabled !== false
}
