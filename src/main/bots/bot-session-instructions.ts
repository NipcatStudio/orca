// A bot session's launch instructions, recorded in its turn context as what its agent was given.
import type { AgentSessionRecord } from '../../shared/agent-session/lifecycle/agent-session-record'
import type { Bot } from '../../shared/bot-types'
import { botPreambleConnectors, type BotRulesOwner, botSessionPreamble } from './bot-preamble'
import {
  botConnectedChatApps,
  type BotChatAppLinks,
  type ChatAppSource
} from '../../shared/connectors/chat-app-registry'
import type { BotSessionPlace } from './bot-orca-cli-command'
import { type BotHomeFilesystem, localBotHomeFilesystem } from './bot-home'
import type { BotTurnContext } from './bot-turn-context'
import type { BotLane, BotLaneStore } from '../../shared/bots/bot-lanes'
import { createChatOrcaSessionIdResolver } from '../runtime/orchestration/addressing/session-lineage/canonical-orca-session-id'

export function botSessionLane(
  state: BotLaneStore | undefined,
  sessionId: string
): BotLane | undefined {
  if (!state) {
    return undefined
  }
  const root = createChatOrcaSessionIdResolver()(sessionId)
  const member = state.memberships.find((entry) => entry.chatId === root)
  return member && state.lanes.find((lane) => lane.id === member.laneId)
}

function startsFresh(record: BotSessionLaunch): boolean {
  return record.instructionsEachStart || record.providerHandleChain.length === 0
}

/** Orca's Tools and Rules reach the context only when its prompt is built now: a fork may carry on
 *  its source's thread, so only an agent that rebuilds its prompt or switched harness counts it as given. */
function rulesDelivered(record: BotSessionLaunch): boolean {
  return (
    record.instructionsEachStart ||
    (record.providerHandleChain.length === 0 &&
      (!record.forkedFrom || record.providerSwitchedAtFence !== undefined))
  )
}

type BotSessionLaunch = Pick<
  AgentSessionRecord,
  | 'sessionId'
  | 'provider'
  | 'instructionsKey'
  | 'botContextKeys'
  | 'forkedFrom'
  | 'providerSwitchedAtFence'
> & {
  location: Pick<AgentSessionRecord['location'], 'workspaceId'> & BotSessionPlace
  /** Empty until the provider has a conversation to resume. */
  providerHandleChain: readonly unknown[]
  /** See `StructuredAgentDefinition.instructionsEachStart`. */
  instructionsEachStart: boolean
  /** Connected iMessage bot id on this host, if paired. */
  imessageBotId?: string | null
}

/** Binds turn context and live iMessage pairing so session launch wiring stays one call. */
export function createBotSessionInstructionsResolver(
  context: Pick<BotTurnContext, 'launched' | 'linkedSkillsLaunched'>,
  imessageBotId?: () => string | null,
  sessionLane?: (sessionId: string) => BotLane | undefined
) {
  return (
    bot:
      | (Pick<Bot, 'id' | 'name' | 'agent' | 'folderWorkspaceId'> &
          Partial<Pick<Bot, 'skillProjects'>> &
          BotRulesOwner)
      | null,
    record: Omit<BotSessionLaunch, 'instructionsEachStart' | 'imessageBotId'>,
    launchDirectory: string,
    linkedSkills: string | null = null,
    instructionsEachStart = false
  ): Promise<string | null> =>
    botSessionInstructions(
      context,
      bot ? [bot] : [],
      { ...record, instructionsEachStart, imessageBotId: imessageBotId?.() ?? null },
      launchDirectory,
      linkedSkills,
      undefined,
      sessionLane?.(record.sessionId)
    )
}

/** Resolves a bot's live connected chat apps for turn-level rules updates. */
export function botTurnChatApps(
  botById: (botId: string) => BotChatAppLinks | undefined,
  imessageBotId?: () => string | null
): (botId: string) => readonly ChatAppSource[] | null {
  return (botId) => {
    const bot = botById(botId)
    return bot ? botConnectedChatApps(bot, { imessageBotId: imessageBotId?.() ?? null }) : null
  }
}

/** A bot session's preamble, read from the folder it runs in, recorded as what its agent has. */
export async function botSessionInstructions(
  context: Pick<BotTurnContext, 'launched' | 'linkedSkillsLaunched'> &
    Partial<Pick<BotTurnContext, 'warmPersisted'>>,
  bots: readonly (Pick<Bot, 'id' | 'name' | 'agent' | 'folderWorkspaceId'> &
    Partial<
      Pick<Bot, 'skillProjects' | 'slack' | 'slackApps' | 'linear' | 'linearWorkspaces' | 'github'>
    >)[],
  record: BotSessionLaunch,
  launchDirectory: string,
  /** How to use its linked projects' skills; a resumed agent gets it on its next turn. */
  linkedSkills: string | null = null,
  fs: Pick<BotHomeFilesystem, 'readText'> = localBotHomeFilesystem,
  lane?: BotLane
): Promise<string | null> {
  await context.warmPersisted?.()
  let neverLinked = false
  const preamble = await botSessionPreamble(
    bots,
    {
      sessionId: record.sessionId,
      workspaceId: record.location.workspaceId,
      launchDirectory,
      provider: record.provider,
      imessageBotId: record.imessageBotId,
      location: record.location
    },
    fs,
    (bot, files, agent, block, cliCommand) => {
      // Unlinking leaves an empty list, so a bot without one never had linked skills to replace.
      neverLinked = bot.skillProjects === undefined
      const connectors = botPreambleConnectors(bot)
      context.launched(
        record.sessionId,
        bot.id,
        launchDirectory,
        files,
        startsFresh(record),
        {
          block,
          agent,
          connectors,
          lane,
          name: bot.name,
          cliCommand,
          delivered: rulesDelivered(record),
          recorded: record.instructionsKey ?? null,
          rebuilt: record.instructionsEachStart
        },
        record.providerHandleChain.length > 0,
        record.botContextKeys,
        { memoryDelivered: false }
      )
    },
    lane
  )
  if (preamble === null) {
    return null
  }
  context.linkedSkillsLaunched(
    record.sessionId,
    linkedSkills,
    startsFresh(record) || (neverLinked && linkedSkills === null)
  )
  return linkedSkills ? `${preamble}\n\n${linkedSkills}` : preamble
}
