import type { BotRunReconcile } from '../automations/bot-automation-launch'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import type { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { isBotGroupMemberSession } from '#shared/bots/groups/bot-group'
import { botHomes } from '#shared/bots/chats/bot-home-of'
import { closeSupersededLooks } from './look-around/bot-superseded-look-close'
import { isBotSessionThreadLinked } from './chats/bot-chat-replacement'
import { botHomeRootOf } from './workspaces/bot-home-chat-name'

const MAX_TRACKED_AUTOMATIONS = 512
const MAX_TRACKED_FAILED_RUNS_PER_AUTOMATION = 32
const limitedBackgroundRunsByRuntime = new WeakMap<
  OrcaRuntimeService,
  Map<string, Map<string, number>>
>()

function getTrackedLimitedRuns(runtime: OrcaRuntimeService): Map<string, Map<string, number>> {
  let byAutomation = limitedBackgroundRunsByRuntime.get(runtime)
  if (!byAutomation) {
    byAutomation = new Map()
    limitedBackgroundRunsByRuntime.set(runtime, byAutomation)
  }
  return byAutomation
}

export async function reconcileLimitedBackgroundRuns(
  runtime: OrcaRuntimeService,
  host: NonNullable<ReturnType<typeof getStructuredAgentSessionHost>>,
  sessionId: string,
  { automationId, bot, scheduledFor, rerun, succeeded }: BotRunReconcile
): Promise<void> {
  if (!succeeded) {
    if (!host.deps.store.isSessionInBackground(sessionId)) {
      return
    }
    const cut = await host
      .journalReads(sessionId)
      .then((reads) => reads.usageLimitCut())
      .catch(() => null)
    if (!cut) {
      return
    }
    const byAutomation = getTrackedLimitedRuns(runtime)
    let tracked = byAutomation.get(automationId)
    if (!tracked) {
      if (byAutomation.size >= MAX_TRACKED_AUTOMATIONS) {
        const oldest = byAutomation.keys().next().value
        if (oldest !== undefined) {
          byAutomation.delete(oldest)
        }
      }
      tracked = new Map()
      byAutomation.set(automationId, tracked)
    }
    if (tracked.size >= MAX_TRACKED_FAILED_RUNS_PER_AUTOMATION && !tracked.has(sessionId)) {
      const oldestSession = tracked.keys().next().value
      if (oldestSession !== undefined) {
        tracked.delete(oldestSession)
      }
    }
    tracked.set(sessionId, scheduledFor)
    return
  }
  const byAutomation = limitedBackgroundRunsByRuntime.get(runtime)
  const tracked = byAutomation?.get(automationId)
  if (!tracked || tracked.size === 0) {
    return
  }
  const rootOf = botHomeRootOf(host)
  const homeRoots = new Set(botHomes(bot).map((entry) => rootOf(entry.sessionId)))
  const eligible: string[] = []
  const stale: string[] = []
  for (const [failedId, failedAt] of tracked.entries()) {
    const superseded = rerun ? failedAt <= scheduledFor : failedAt < scheduledFor
    if (failedId === sessionId || !superseded) {
      continue
    }
    const root = rootOf(failedId)
    if (
      !host.deps.store.getConversation(failedId) ||
      !host.deps.store.isSessionInBackground(failedId) ||
      homeRoots.has(root) ||
      isBotGroupMemberSession(failedId) ||
      isBotGroupMemberSession(root) ||
      isBotSessionThreadLinked(runtime, failedId) ||
      (root !== failedId && isBotSessionThreadLinked(runtime, root))
    ) {
      stale.push(failedId)
      continue
    }
    eligible.push(failedId)
  }
  for (const failedId of stale) {
    tracked.delete(failedId)
  }
  if (eligible.length > 0) {
    await closeSupersededLooks(host, eligible)
    for (const failedId of eligible) {
      if (!host.deps.store.isSessionInBackground(failedId)) {
        tracked.delete(failedId)
      }
    }
  }
  if (tracked.size === 0 && byAutomation?.get(automationId) === tracked) {
    byAutomation.delete(automationId)
  }
}
