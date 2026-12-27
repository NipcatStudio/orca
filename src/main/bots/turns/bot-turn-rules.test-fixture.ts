// A launch whose Tools and Rules the session already holds, for tests about everything else.
import { botRulesKey, type BotLaunchedRules } from './bot-turn-rules-update'
import { currentNipcatBotFocusEnabled } from '../nipcat-bot-focus-policy'
import { applyNipcatBotFocusRulesBlock } from '../nipcat-bot-focus-rules'

const HELD = {
  block: applyNipcatBotFocusRulesBlock(
    '## Tools\n\n- one\n\n## Rules\n\n- one',
    currentNipcatBotFocusEnabled()
  ),
  name: 'Scout'
}

export const HELD_BOT_RULES: BotLaunchedRules = {
  ...HELD,
  delivered: true,
  rebuilt: false,
  recorded: botRulesKey(HELD)
}

/** The agent took the turn and its receipt was written. */
export const TAKEN = { instructionsRecorded: true } as const
