import type { BotLane } from '../../shared/bots/bot-lanes'
import type { Held } from './bot-turn-context-types'
import type { BotTurnGiven as Given } from './bot-turn-given'
import type { BotTurnGivenStore } from './bot-turn-given-store'
import type { BotTurnLinkedSkills } from './bot-turn-linked-skills'
import { type BotMemoryTopics, readBotMemoryTopics } from './bot-turn-memory-update'
import { relinkedSkills } from './bot-turn-linked-skills'
import { createBotTurnEndWait } from './bot-turn-given'
import type { StructuredAgentSessionTurnContextPlan as TurnPlan } from '../native-chat/agent-session-wire/structured-agent-session-turn-context'
import { withBotRulesUpdate } from './bot-turn-rules-update'
import { botRulesBlock } from './bot-preamble'

export function createBotTurnGivenState(args: {
  givenStore?: BotTurnGivenStore
  linkedSkills: BotTurnLinkedSkills
  turnEndWaitMs?: number
  fs: Parameters<typeof readBotMemoryTopics>[0]
  currentRulesBlock?: (botId: string, sessionId: string) => string | null
  currentLane: (sessionId: string) => BotLane | undefined
  currentBotName: (botId: string) => string | null
}) {
  const { givenStore, linkedSkills, currentRulesBlock, currentLane, currentBotName } = args
  const given = new Map<string, Given>()
  const readTopics = (folder: string): Promise<BotMemoryTopics> =>
    readBotMemoryTopics(args.fs, folder)
  const compactions = new Map<string, number>()
  const compactionGeneration = (sessionId: string): number => compactions.get(sessionId) ?? 0
  const preLaunch = new Map<
    string,
    { soul: string | null; rules: string | null; skills: string | null }
  >()
  const turnEnd = createBotTurnEndWait(given, args.turnEndWaitMs)
  const firstRunEnd = createBotTurnEndWait(given, args.turnEndWaitMs)
  const storedAfterTurn = async (sessionId: string) => {
    await Promise.all([turnEnd.stored(sessionId), firstRunEnd.stored(sessionId)])
    return given.get(sessionId)
  }
  const persistEntry = (sessionId: string, entry: Given): void => {
    if (!givenStore) {
      return
    }
    if (entry.soul !== null || entry.memory !== null || entry.orcaRules.held !== null) {
      givenStore.set(sessionId, {
        soulHash: entry.soul,
        memoryHash: entry.memory,
        rulesHash: entry.orcaRules.held,
        memoryText: entry.memoryText
      })
    }
  }
  const update = (sessionId: string, fields: Partial<Omit<Given, 'botId' | 'folder'>>): void => {
    const entry = given.get(sessionId)
    if (entry) {
      const next = { ...entry, ...fields }
      given.set(sessionId, next)
      if (
        'soul' in fields ||
        'memory' in fields ||
        'memoryText' in fields ||
        'orcaRules' in fields
      ) {
        persistEntry(sessionId, next)
      }
    }
  }
  const markTurnActive = (
    sessionId: string,
    extra?: Partial<Omit<Given, 'botId' | 'folder'>>
  ): void => {
    const entry = given.get(sessionId)
    if (entry) {
      update(sessionId, { ...extra, turnEpoch: entry.turnEpoch + 1, turnActive: true })
    }
  }
  /** A project linked or unlinked since launch makes the list the agent should have now. */
  const relinked = async (sessionId: string, entry: Given): Promise<Given> => {
    const next = await relinkedSkills(linkedSkills, sessionId, entry)
    if (next) {
      update(sessionId, next)
    }
    return given.get(sessionId) ?? entry
  }
  /** Orca's Tools and Rules, under the bot's current name, go first, where they outrank memory. */
  const withOrcaRules = (sessionId: string, entry: Given, held: Held, plan: TurnPlan | null) => {
    const known = {
      ...entry.orcaRules,
      block:
        currentRulesBlock?.(entry.botId, sessionId) ??
        (entry.orcaRules.agent
          ? botRulesBlock(entry.orcaRules.agent, entry.orcaRules.connectors)
          : entry.orcaRules.block),
      lane: currentLane(sessionId),
      name: currentBotName(entry.botId) ?? entry.orcaRules.name
    }
    return withBotRulesUpdate(known, held, plan, (orcaRules) => update(sessionId, { orcaRules }))
  }
  return {
    given,
    preLaunch,
    persistEntry,
    update,
    markTurnActive,
    relinked,
    withOrcaRules,
    turnEnd,
    firstRunEnd,
    storedAfterTurn,
    readTopics,
    compactions,
    compactionGeneration
  }
}

export type BotTurnGivenState = ReturnType<typeof createBotTurnGivenState>
