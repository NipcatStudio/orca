import type { BotTurnEndMemory } from './soul-memory/bot-turn-end-memory'
import type { BotTurnGivenStore, PersistedBotTurnGiven } from './bot-turn-given-store'
import type { BotLaunchedRules } from './turns/bot-turn-rules-update'

export function createGivenPersistence(
  given: BotTurnEndMemory['given'],
  update: BotTurnEndMemory['update'],
  store?: BotTurnGivenStore
) {
  const preLaunch = new Map<
    string,
    { soul: string | null; rules: string | null; skills: string | null }
  >()
  return {
    warmPersisted: async () => store?.load(),
    restore(
      sessionId: string,
      resumed: boolean,
      rules: BotLaunchedRules
    ): PersistedBotTurnGiven | undefined {
      if (!resumed) {
        store?.delete(sessionId)
        preLaunch.delete(sessionId)
        return undefined
      }
      const prior = given.get(sessionId)
      const persisted = store?.get(sessionId)
      preLaunch.set(sessionId, {
        soul: persisted?.soulHash ?? prior?.soul ?? null,
        rules: persisted?.rulesHash ?? rules.recorded ?? prior?.orcaRules.held ?? null,
        skills: prior?.skills ?? null
      })
      return persisted
    },
    persist(sessionId: string, fields?: Parameters<BotTurnEndMemory['update']>[1]): void {
      if (
        !store ||
        (fields &&
          !(
            'soul' in fields ||
            'memory' in fields ||
            'memoryText' in fields ||
            'orcaRules' in fields
          ))
      ) {
        return
      }
      const entry = given.get(sessionId)
      if (
        entry &&
        (entry.soul !== null || entry.memory !== null || entry.orcaRules.held !== null)
      ) {
        store.set(sessionId, {
          soulHash: entry.soul,
          memoryHash: entry.memory,
          rulesHash: entry.orcaRules.held,
          memoryText: entry.memoryText
        })
      }
    },
    instructionsFrozen(sessionId: string): void {
      const entry = given.get(sessionId)
      if (!entry) {
        return
      }
      const frozen = preLaunch.get(sessionId)
      const rules = frozen?.rules ?? entry.orcaRules.recorded
      update(sessionId, {
        soul: frozen?.soul ?? null,
        ...(frozen ? { skills: frozen.skills } : {}),
        orcaRules: { ...entry.orcaRules, held: rules, recorded: rules, rebuilt: false }
      })
    }
  }
}
