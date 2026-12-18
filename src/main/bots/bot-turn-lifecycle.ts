import { type BotTurnEndMemory, endBotTurnMemory } from './bot-turn-end-memory'
import type { BotTurnGiven } from './bot-turn-given'
import type { BotFirstRun } from './bot-turn-context-types'

export function endBotTurnWithMemory(
  memory: BotTurnEndMemory,
  turnEnd: { track: (sessionId: string, done: Promise<unknown>) => void },
  sessionId: string,
  turnId: string,
  readItems: Parameters<typeof endBotTurnMemory>[3],
  writeNote: Parameters<typeof endBotTurnMemory>[4],
  recordBotContextKeys: Parameters<typeof endBotTurnMemory>[5]
): void {
  const done = endBotTurnMemory(
    memory,
    sessionId,
    turnId,
    readItems,
    writeNote,
    recordBotContextKeys
  )
  if (done) {
    turnEnd.track(sessionId, done)
  }
}

export function trackFirstRunReply(args: {
  given: ReadonlyMap<string, BotTurnGiven>
  firstRun: BotFirstRun
  firstRunEnd: { track: (sessionId: string, done: Promise<unknown>) => void }
  sessionId: string
  turnId: string
  readItems: Parameters<BotFirstRun['turnReplied']>[3]
}): void {
  const entry = args.given.get(args.sessionId)
  const done = entry?.firstRunRulesGiven
    ? args.firstRun.turnReplied(entry.botId, args.sessionId, args.turnId, args.readItems)
    : null
  if (done) {
    args.firstRunEnd.track(args.sessionId, done)
  }
}
