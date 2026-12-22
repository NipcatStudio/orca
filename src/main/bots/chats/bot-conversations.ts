// Where a connector conversation for a bot runs: a native chat in the bot's home, while the bot takes conversations.
import type { Bot } from '../../../shared/bot-types'
import {
  CONNECTOR_MAX_WORK_LINKS,
  ConnectorWorkLink
} from '../../../shared/connector-work-link-contract'
import { folderWorkspaceKey } from '../../../shared/workspace/identity/workspace-scope'
import {
  ConversationLaunchRefusal,
  type ConversationBots
} from '../../external-conversations/external-conversation-bots'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import { runtimeBotChats, startBotSession } from './bot-chat-session'
import {
  botEffectiveLaunchOptions,
  botSessionOverridesRefusal,
  botWithSessionOverrides
} from './bot-start-options'
import type { BotSessionOverrides } from '#shared/bots/bot-session-overrides'
import { handleBotItemAskPress, runtimeBotItemAskPress } from '../items/bot-item-ask-press'
import type { BotController } from '../core/bot-controller'
import { laneMailTarget } from '../bot-lane-mail'
import type { BotWorkRecord } from '../work/bot-work-record'
import type { BotRequestAsker } from '../../../shared/bots/access/bot-acts-for'
import { getStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { botSessionAgent } from '../turns/bot-preamble'
import { connectorOpenerActsFor } from '../access/bot-stamped-askers'

export function botConversations(deps: {
  bots: Pick<BotController, 'enabled' | 'list'>
  /** The bot's Chat, created on first use. */
  ensureChat: (botId: string) => Promise<string>
  /** A specific lane's current chat, created on first use. */
  ensureLaneChat?: (bot: Bot, laneId: string) => Promise<string>
  /** A new native chat in the bot's home, acting for whom it is opened for. */
  startSession: (
    bot: Bot,
    actsFor: BotRequestAsker[],
    overrides?: BotSessionOverrides
  ) => Promise<string>
  /** Live provider of an existing session; absent falls back to `bot.agent`. */
  sessionProvider?: (sessionId: string) => string | undefined
  botWork: Pick<BotWorkRecord, 'pullRequests'>
  launchOptions: (bot: Bot) => Record<string, string>
  pressItemAsk?: ConversationBots['pressItemAsk']
}): ConversationBots {
  const find = (botId: string) => deps.bots.list().find((entry) => entry.id === botId)
  return {
    refusal: (botId) => {
      // Bots off: the hello lists none, and a message already in flight finds none either.
      const bot = deps.bots.enabled() ? find(botId) : undefined
      return !bot ? 'bot_not_found' : bot.paused ? 'bot_paused' : null
    },
    open: async (target, opener) => {
      const bot = find(target.botId)
      if (!bot) {
        throw new Error('bot_not_found')
      }
      // Overrides apply only to a new topic chat; bot-chat and bot-lane destinations keep their defaults.
      let sessionId: string
      let effectiveBot = bot
      if (target.kind === 'bot-lane') {
        sessionId = deps.ensureLaneChat
          ? await deps.ensureLaneChat(bot, target.laneId)
          : await deps.ensureChat(target.botId)
      } else if (target.kind === 'bot-chat') {
        sessionId = await deps.ensureChat(target.botId)
      } else {
        const refusal = botSessionOverridesRefusal(bot, opener.overrides)
        if (refusal) {
          throw new ConversationLaunchRefusal(refusal)
        }
        effectiveBot = botWithSessionOverrides(bot, opener.overrides)
        const actsFor = connectorOpenerActsFor(opener)
        sessionId = opener.overrides
          ? await deps.startSession(effectiveBot, actsFor, opener.overrides)
          : await deps.startSession(effectiveBot, actsFor)
      }
      return {
        worktreeId: folderWorkspaceKey(bot.folderWorkspaceId),
        sessionId,
        agent: botSessionAgent(effectiveBot.agent, deps.sessionProvider?.(sessionId))
      }
    },
    workLinks: async ({ bot, source, externalId }) =>
      bot
        ? (
            await deps.botWork.pullRequests(
              bot.botId,
              { source, externalId },
              CONNECTOR_MAX_WORK_LINKS
            )
          ).flatMap((pr) => {
            // One link the cloud couldn't read is left out alone.
            const link = ConnectorWorkLink.safeParse({
              url: pr.url,
              title: `Pull request #${pr.number}`
            })
            return link.success ? [link.data] : []
          })
        : [],
    targetSelection: (botId) => {
      const bot = find(botId)
      const options = bot && deps.launchOptions(bot)
      return bot
        ? { agent: bot.agent, ...(options && Object.keys(options).length > 0 ? { options } : {}) }
        : null
    },
    ...(deps.pressItemAsk ? { pressItemAsk: deps.pressItemAsk } : {})
  }
}

export function runtimeBotConversations(runtime: OrcaRuntimeService): ConversationBots {
  const chats = runtimeBotChats(runtime)
  return botConversations({
    bots: runtime.parts.bots.records,
    ensureChat: (botId) => chats.ensure(botId, 'owner'),
    ensureLaneChat: async (bot, laneId) =>
      (await laneMailTarget(runtime, bot, laneId, null, 'owner', true)).sessionId,
    // Stamped as it is made, so whose its work is never waits on its first message being read.
    startSession: (bot, actsFor) =>
      startBotSession(runtime, bot, { background: true, actsFor: { actsFor } }),
    sessionProvider: (sessionId) =>
      getStructuredAgentSessionHost()?.deps.store.getConversation(sessionId)?.provider,
    botWork: runtime.parts.bots.botWork,
    launchOptions: (bot) =>
      botEffectiveLaunchOptions(runtime.parts.host.requireStore().getSettings(), bot),
    pressItemAsk: (input) => handleBotItemAskPress(runtimeBotItemAskPress(runtime), input)
  })
}
