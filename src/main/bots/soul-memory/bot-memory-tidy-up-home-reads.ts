// What a tidy-up reads from the bot's home once it holds its slot, each read cut off at the limit.
import { join } from 'node:path'
import { TIDY_UP_OPS_PILOT_FILE } from './bot-memory-ops-pilot'
import { tidyUpForgotten } from '../bot-memory-tidy-up-forgotten'
import type { BotTidyUpRunnerDeps } from './bot-memory-tidy-up-runner-deps'
import type { TidyUpReads } from './bot-tidy-up-slots'

export async function readTidyUpHome(
  reads: TidyUpReads,
  deps: Pick<BotTidyUpRunnerDeps, 'fs' | 'memoryFiles' | 'ownerNames' | 'memory' | 'now'>,
  folder: string,
  botId: string
) {
  const version = deps.memory.version(botId)
  const current = () => deps.memory.version(botId) === version
  const memory = (await reads.read(deps.fs.readText(join(folder, 'MEMORY.md')))) ?? ''
  const files = await reads.read(deps.memoryFiles(folder))
  // The marker counts by being there: its contents are never read.
  const marker = await reads.read(deps.fs.statFile(join(folder, TIDY_UP_OPS_PILOT_FILE)))
  const pilot = marker !== null
  // A failed name read never fails the run: then only the word "owner" counts.
  const names = pilot
    ? await reads.read(deps.ownerNames?.().catch(() => []) ?? Promise.resolve([]))
    : []
  const history = await reads.read(deps.memory.history(botId).catch(() => null))
  return history
    ? { memory, files, pilot, names, current, forgotten: tidyUpForgotten(history, deps.now()) }
    : null
}
