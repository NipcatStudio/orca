import { BOT_ITEMS_UI_READY } from '#shared/bot-items-ui'
import type { BotWorkChoices } from '#shared/bots/settings/bot-work-choices'
import type { BotAgent } from '#shared/bot-types'
import type { BotTurnNote } from './items/bot-idle-items-note'
export { currentNipcatBotFocusEnabled } from './nipcat-bot-focus-policy'

export const NIPCAT_NEEDS_YOU_HARD_BOUNDARY_RULE =
  '- Needs you hard boundary: "owner decisions" means ONLY (1) a requirement or architecture conflict that changes contracts, (2) a human-only action (sign-in, 2FA, approval, subjective review), (3) an irreversible external action (push main, release, destructive change), or (4) two failed fix rounds. Decide and record routine implementation choices yourself.'

const NEEDS_YOU_SECTION_SUFFIX = `\n\n${NIPCAT_NEEDS_YOU_HARD_BOUNDARY_RULE}`

/** Win32 Codex sandbox escalation rule is skipped for Antigravity when Bot focus mode is ON. */
export function shouldIncludeWindowsSandboxCliRule(
  platform: NodeJS.Platform,
  agent: BotAgent,
  focusEnabled: boolean
): boolean {
  return platform === 'win32' && (!focusEnabled || agent !== 'antigravity')
}

/** Appends the short Needs you hard-boundary rule without mutating upstream English core rules. */
export function applyNipcatBotFocusRulesBlock(
  block: string,
  options:
    | boolean
    | { enabled: boolean; itemsUiReady: boolean; questions?: BotWorkChoices['questions'] }
): string {
  const enabled = typeof options === 'boolean' ? options : options.enabled
  const itemsUiReady = typeof options === 'boolean' ? BOT_ITEMS_UI_READY : options.itemsUiReady
  const questions = typeof options === 'boolean' ? undefined : options.questions
  if (!enabled || !itemsUiReady || questions === 'chat') {
    return block
  }
  if (block.includes(NIPCAT_NEEDS_YOU_HARD_BOUNDARY_RULE)) {
    return block
  }
  return `${block}${NEEDS_YOU_SECTION_SUFFIX}`
}

/** Strips the Nipcat Needs you hard-boundary suffix when restoring native OFF text. */
export function stripNipcatBotFocusRulesBlock(block: string): string {
  if (block.endsWith(NEEDS_YOU_SECTION_SUFFIX)) {
    return block.slice(0, -NEEDS_YOU_SECTION_SUFFIX.length)
  }
  if (block.includes(NEEDS_YOU_SECTION_SUFFIX)) {
    return block.replace(NEEDS_YOU_SECTION_SUFFIX, '')
  }
  return block
}

/** Reconciles a cached fallback rules block against the current focus mode when live bot lookup is unavailable. */
export function reconcileNipcatFallbackRulesBlock(
  block: string,
  options: { enabled: boolean; itemsUiReady: boolean }
): string {
  return applyNipcatBotFocusRulesBlock(stripNipcatBotFocusRulesBlock(block), options)
}

/** Hides the periodic every-5-turn unanswered reminder text while preserving native personTurns counting. */
export function focusUnansweredQuestionNote(
  note: BotTurnNote | null,
  enabled: boolean
): BotTurnNote | null {
  return enabled && note?.text ? { ...note, text: '' } : note
}
