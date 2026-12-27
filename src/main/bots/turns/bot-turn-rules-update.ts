import { botLaneCharter, type BotLane } from '#shared/bots/bot-lanes'
// Orca's Tools and Rules a running bot chat should have, with the bot's name, against what its
// provider context holds. The block is the host's own: a newer build's reaches a chat on its first
// turn under that build, and a rename on the next turn of each chat.

import type { BotAgent } from '../../../shared/bot-types'
import {
  formatBotRulesText,
  formatBotRulesUpdate
} from '../../../shared/bots/turns/bot-rules-update-text'
import {
  botConnectedChatApps,
  type ChatAppSource
} from '../../../shared/connectors/chat-app-registry'
import type { StructuredAgentSessionTurnContextPlan } from '../../native-chat/agent-session-wire/structured-agent-session-turn-context'
import { BOT_ITEMS_UI_READY } from '#shared/bot-items-ui'
import { botTurnFingerprint as fingerprint } from '../soul-memory/bot-turn-memory-update'
import { botRulesBlock, type BotPreambleConnectors, type BotRulesOwner } from './bot-preamble'
import { currentNipcatBotFocusEnabled } from '../nipcat-bot-focus-policy'
import { reconcileNipcatFallbackRulesBlock } from '../nipcat-bot-focus-rules'

// Bumped when stored keys stop vouching for contexts; v2: resumed Claude kept its first prompt.
const KEY_VERSION = 'v2'

/** What an update sends: the launch prompt's name line, then the block. */
const rulesWithCharter = ({
  block,
  name,
  lane
}: {
  block: string
  name: string
  lane?: BotLane
}) => ({ name, block: lane ? `${botLaneCharter(lane)}\n\n${block}` : block })

/** The key a session's receipt stores for what an update sends. */
export const botRulesKey = (rules: { block: string; name: string; lane?: BotLane }): string =>
  fingerprint(
    `${KEY_VERSION}\n${formatBotRulesText(rulesWithCharter(rules))}${rules.lane ? `\n${rules.lane.id}:${rules.lane.charterRevision}` : ''}`
  )

/** What a launch knows of the block. */
export type BotLaunchedRules = {
  lane?: BotLane
  /** The Tools and Rules this host renders for the session's agent. */
  block: string
  /** Session provider so dynamic host-setting and per-bot chat app rules refresh on later turns. */
  agent?: BotAgent
  /** Connected native services for conditional rule assembly. */
  connectors?: BotPreambleConnectors
  /** The bot's name the launch prompt states. */
  name: string
  /** The session's resolved Orca CLI command, kept across rules updates. */
  cliCommand?: string
  /** Whether the launch gave the agent `block` (a fresh context, or one that rebuilds its prompt). */
  delivered: boolean
  /** The session's receipt: the key its context was confirmed to hold; null: unknown. */
  recorded: string | null
  /** Whether the agent rebuilds its prompt on every start, resumed or not. */
  rebuilt: boolean
}

export type BotTurnRules = {
  lane?: BotLane
  block: string
  agent?: BotAgent
  connectors?: BotPreambleConnectors
  /** The bot's name as of the latest turn, or the launch's. */
  name: string
  cliCommand?: string
  /** The key the agent holds, as far as Orca knows; null: unknown, so the next turn sends it. */
  held: string | null
  /** The session's receipt as this host last knew it. */
  recorded: string | null
  rebuilt: boolean
}

export function botLaunchedTurnRules(launch: BotLaunchedRules): BotTurnRules {
  const { block, agent, connectors, name, cliCommand, delivered, recorded, rebuilt } = launch
  return {
    block,
    ...(agent ? { agent } : {}),
    ...(connectors ? { connectors } : {}),
    name,
    ...(cliCommand ? { cliCommand } : {}),
    lane: launch.lane,
    held: delivered ? botRulesKey(launch) : recorded,
    recorded,
    rebuilt
  }
}

/** What a confirmed open records: the key actually delivered to the opened context, and whether any
 *  context it opens was given it. When a resumed launch froze its instructions file (`!rebuilt`), a
 *  stale or unrecorded `held` key preserves the frozen file's version instead of stamping the new one. */
export function botLaunchedInstructions(
  rules: BotTurnRules
): { key: string; rebuilt: boolean } | null {
  const currentKey = botRulesKey(rules)
  if (!rules.rebuilt && rules.held !== currentKey) {
    return rules.held ? { key: rules.held, rebuilt: false } : null
  }
  return { key: currentKey, rebuilt: rules.rebuilt }
}

/** Refreshes a running chat's rules block and name from live bot and chat-app state. */
export function resolvedBotTurnRules(
  orcaRules: BotTurnRules,
  botId: string,
  bot: BotRulesOwner | null,
  currentBotChatApps?: (botId: string, agent: BotAgent) => readonly ChatAppSource[] | null,
  lane?: BotLane
): BotTurnRules {
  const { agent, block, name, cliCommand } = orcaRules
  const focusEnabled = currentNipcatBotFocusEnabled()
  const nextChatApps = currentBotChatApps && agent ? currentBotChatApps(botId, agent) : null
  const nextBlock =
    agent && (nextChatApps !== null || bot !== null)
      ? botRulesBlock(
          agent,
          bot,
          nextChatApps ?? (bot ? botConnectedChatApps(bot) : undefined),
          cliCommand,
          focusEnabled
        )
      : reconcileNipcatFallbackRulesBlock(block, {
          enabled: focusEnabled,
          itemsUiReady: BOT_ITEMS_UI_READY
        })
  return { ...orcaRules, lane, block: nextBlock, name: bot?.name ?? name }
}

/** `plan` with the block put first when the agent may not hold it, or only its receipt owed when the
 *  launch gave it. At least once: only a written receipt moves `held`, so an unwritten one (a crash,
 *  a takeover) sends the block again. */
export function withBotRulesUpdate(
  known: BotTurnRules,
  /** The record's receipt now; when it moved from what this host knew (a rewind dropped it, an
   *  open set it), it is what the agent's context holds. */
  held: string | null | undefined,
  plan: StructuredAgentSessionTurnContextPlan | null,
  keep: (rules: BotTurnRules, sent?: boolean) => void
): StructuredAgentSessionTurnContextPlan | null {
  const moved = held !== undefined && held !== known.recorded
  const rules = moved ? { ...known, held, recorded: held } : known
  if (moved) {
    keep(rules)
  }
  const key = botRulesKey(rules)
  const send = rules.held !== key
  if (!send && rules.recorded === key) {
    return plan
  }
  const withRules = (text?: string) =>
    [send ? formatBotRulesUpdate(rules) : null, text].filter(Boolean).join('\n\n')
  return {
    ...plan,
    text: [
      ...(send ? [formatBotRulesUpdate(rulesWithCharter(rules))] : []),
      ...(plan?.text ? [plan.text] : [])
    ].join('\n\n'),
    ...(plan?.standing
      ? { standing: { ...plan.standing, rest: withRules(plan.standing.rest) } }
      : {}),
    instructionsKey: key,
    given: (receipt) => {
      plan?.given(receipt)
      if (receipt.instructionsRecorded) {
        keep({ ...rules, held: key, recorded: key }, send)
      }
    }
  }
}
