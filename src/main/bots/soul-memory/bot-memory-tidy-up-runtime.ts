// The runtime's one Tidy-up runner, ticked with Look around's on the automation scheduler.
import { isBotBackgroundRun } from '../automations/bot-background-run-records'
import { memoryFiles } from '../bot-memory-tidy-up-files'
import { timedOwnerChatLines, withOwnerAnswers } from '../bot-memory-tidy-up-chats'
import type { Bot } from '#shared/bot-types'
import { botOfHomeWorkspace } from '#shared/bots/workspaces/bot-homes'
import { folderWorkspaceKey } from '#shared/workspace/identity/workspace-scope'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import { readAgentSessionRecordStore } from '../../runtime/orchestration/addressing/session-lineage/structured-session-lineage'
import { botBackgroundUsageLimit } from '../automations/bot-background-usage-limit'
import { botTurns, runtimeBotAutomationSessions } from '../runs/bot-automation-sessions'
import { systemBackgroundRunPower } from '../automations/bot-background-run-power'
import { requireStructuredHost } from '../chats/bot-chat-session'
import { botChatReads } from '../chats/bot-chat-reads'
import { withoutExpiredAttachmentReferencesInText } from './bot-chat-attachment-references'
import { agentSessionAttachmentStoreRoot } from '../../native-chat/agent-session-attachments/agent-session-attachment-references'
import { tidyUpNoteBody } from '#shared/bots/soul-memory/bot-tidy-up'
import { writeInChat } from '../chats/bot-chat-status-line'
import { tidyUpOffNoteBody } from '#shared/bots/look-around/bot-look-around-off-note'
import { botRunFailure } from '../runs/bot-run-failure-code'
import { botHomeFolder, localBotHomeFilesystem } from '../workspaces/bot-home'
import { LOOK_FAILURES_TO_TURN_OFF } from '../look-around/bot-look-around-failures'
import { chatsSpokenInSince, TIDY_UP_CHATS, type TidyUpChat } from './bot-memory-tidy-up'
import { hostSalvageStore } from './bot-memory-salvage-store'
import { hostOwnerNames } from './bot-owner-names'
import { BotTidyUpRunner } from './bot-memory-tidy-up-runner'
import { ownSkillsText } from './bot-memory-tidy-up-skills'
import { botOwnSkillTexts } from '../skills/bot-own-skills'
import { watchBotTurnEnds } from '../runs/bot-run-turn-watch'

const runners = new WeakMap<object, BotTidyUpRunner>()

function botSessions(bot: Bot) {
  const reader = readAgentSessionRecordStore()
  if (!reader) {
    return []
  }
  const home = folderWorkspaceKey(bot.folderWorkspaceId)
  return (reader.listRecordsInWorkspace?.(home) ?? reader.listRecords()).filter(
    (record) => botOfHomeWorkspace([bot], record.location.workspaceId) !== null
  )
}

export function runtimeTidyUpRunner(runtime: OrcaRuntimeService): BotTidyUpRunner {
  const existing = runners.get(runtime)
  if (existing) {
    return existing
  }
  const store = runtime.parts.bots.lookAround
  const runner = new BotTidyUpRunner({
    bots: () => (runtime.parts.bots.records.enabled() ? runtime.parts.bots.records.list() : []),
    unsettled: runtime.parts.bots.unsettledBotSessions,
    store,
    newChats: async (bot, since, readAt) => {
      const reads = botChatReads(runtime)
      const chats: TidyUpChat[] = []
      // Newest first, and no more than the prompt reads.
      for (const record of chatsSpokenInSince(botSessions(bot), since)) {
        if (chats.length === TIDY_UP_CHATS.max) {
          break
        }
        const { sessionId } = record
        if (isBotBackgroundRun(store, record)) {
          continue
        }
        const lines = timedOwnerChatLines(
          await reads.messagesSince(sessionId, since),
          since,
          readAt
        )
        if (lines.some(({ by }) => by === 'owner')) {
          chats.push({ title: record.conversationName ?? null, lines })
        }
      }
      const items = await runtime.parts.bots.botItems.existingStore(false)
      const answers = await items?.ownerAnswersSince(bot.id, since, TIDY_UP_CHATS.max, readAt)
      return withOwnerAnswers(chats, answers ?? [], since)
    },
    stripExpiredAttachments: async (text) => {
      const host = await requireStructuredHost(runtime)
      return withoutExpiredAttachmentReferencesInText(
        agentSessionAttachmentStoreRoot(host.deps.journalDatabase.stateDirectory),
        text
      )
    },
    busy: (bot) => botSessions(bot).some(({ sessionId }) => botTurns.running(sessionId)),
    memory: runtime.parts.bots.records.memory,
    fs: localBotHomeFilesystem,
    salvage: hostSalvageStore(),
    ownerNames: hostOwnerNames,
    memoryFiles,
    ownSkills: async (folder) => ownSkillsText(await botOwnSkillTexts(folder)),
    homeFolder: (bot) => botHomeFolder(bot),
    // Never installs the chat host again once the host is shutting down.
    sessions: runtimeBotAutomationSessions(runtime, { refuseDuringShutdown: true }),
    stopTurn: botTurns.stop,
    turnRunning: botTurns.running,
    ...botBackgroundUsageLimit(runtime),
    watchTurns: async () => watchBotTurnEnds(await requireStructuredHost(runtime)),
    noteTidied: (bot, note) =>
      writeInChat(bot.chatSessionId ?? undefined, tidyUpNoteBody(note), 'tidy-up'),
    turnOff: async (bot, lastError, stillNeeded) => {
      let turnedOff = false
      const off = await runtime.parts.bots.records.update(bot.id, (current) => {
        turnedOff = stillNeeded(current)
        return turnedOff ? { tidyUp: { on: false } } : null
      })
      if (turnedOff) {
        writeInChat(
          off.chatSessionId ?? undefined,
          tidyUpOffNoteBody({
            botId: off.id,
            count: LOOK_FAILURES_TO_TURN_OFF,
            error: lastError,
            failure: botRunFailure(lastError)
          }),
          'tidy-up'
        )
      }
    },
    power: systemBackgroundRunPower(),
    changed: (botId) =>
      runtime.parts.bots.notifyBotsChanged({ botIds: [botId], kinds: ['lookAround'] }),
    now: Date.now
  })
  runners.set(runtime, runner)
  return runner
}
