import type { AgentSessionRecord } from '#shared/agent-session/lifecycle/agent-session-record'
import { isBotGroupMemberSession } from '#shared/bots/groups/bot-group'
import { botHomeOfSession } from '#shared/bots/chats/bot-home-of'
import { botOfHomeWorkspace } from '#shared/bots/workspaces/bot-homes'
import type { AgentSessionRecordStore } from '../runtime/agent-session/records/agent-session-record-store'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { createChatOrcaSessionIdResolver } from '../runtime/orchestration/addressing/session-lineage/canonical-orca-session-id'
import { conversationRecordReader } from '../runtime/orchestration/addressing/session-lineage/structured-session-lineage'
import { findLinkForSession } from '../external-conversations/external-conversation-links'

export function isExclusiveAutomationChat(
  runtime: OrcaRuntimeService,
  record: AgentSessionRecord,
  store: AgentSessionRecordStore,
  worker: boolean
): boolean {
  const { sessionId } = record
  if (
    !worker &&
    (!store.isSessionInBackground(sessionId) ||
      store.isSessionTabVisible(sessionId) ||
      runtime.parts.chats.chatTabPeople(sessionId).some((p) => p !== 'owner'))
  ) {
    return false
  }
  const profile = runtime.parts.host.requireStore()
  const bots = profile.getBots?.()
  if (!bots) {
    return false
  }
  if (!worker) {
    if (!botOfHomeWorkspace(bots, record.location.workspaceId)) {
      return false
    }
    const started = profile
      .getAutomationRunsSnapshot?.()
      .some(
        (run) =>
          run.sessionKind === 'chat' &&
          run.chatSessionId === sessionId &&
          run.startedChatSessionId === sessionId
      )
    // Only recorded background runs qualify, never legacy name/prompt guesses.
    if (
      !started &&
      !runtime.parts.bots.lookAround.botOfLook(sessionId) &&
      !runtime.parts.bots.lookAround.botOfTidyUp(sessionId)
    ) {
      return false
    }
  }
  const rootOf = createChatOrcaSessionIdResolver(conversationRecordReader(store))
  const root = rootOf(sessionId)
  const ids = root === sessionId ? [sessionId] : [root, sessionId]
  const lanes = profile.getBotLanes?.()
  const seam = runtime.parts.bots.getExternalConversationSeam()
  return (
    !!lanes &&
    !ids.some(isBotGroupMemberSession) &&
    !bots.some((bot) => botHomeOfSession(bot, root, rootOf) !== null) &&
    !lanes.lanes.some((lane) => lane.currentChatId && rootOf(lane.currentChatId) === root) &&
    !ids.some((id) => seam?.linkForSession(id) || findLinkForSession(profile, id))
  )
}
