// A running bot chat hears of outside memory changes and receipts its own committed writes.
import type { BotLane } from '../../shared/bots/bot-lanes'
import type { AgentJournalMessageItem } from '../../shared/agent-session/journal/agent-session-journal-types'
import {
  type BotMemoryTopics,
  botMemoryTopicsKey,
  botTurnFingerprint as fingerprint,
  readBotMemoryTopics
} from './bot-turn-memory-update'
import type { BotRecentChatsSection } from './bot-recent-chats'
import { type BotTurnNote, type BotTurnNoteRead, withNoteGiven } from './bot-active-work'
import {
  type BotTurnLinkedSkills,
  linkedProjectsKey,
  linkedSkillsUpdate as skillsUpdate,
  NO_BOT_TURN_LINKED_SKILLS,
  relinkedSkills
} from './bot-turn-linked-skills'
import type { BotTurnContext, BotFirstRun, Held } from './bot-turn-context-types'
import type { StructuredAgentSessionTurnContextPlan as TurnPlan } from '../native-chat/agent-session-wire/structured-agent-session-turn-context'
import { botLaunchedInstructions, withBotRulesUpdate } from './bot-turn-rules-update'
import {
  type BotTurnGiven as Given,
  botTurnHomeUpdate,
  clearedBotTurnFiles,
  createBotTurnEndWait,
  launchedBotTurnGiven,
  rewoundBotTurnFiles
} from './bot-turn-given'
import { NO_BOT_CHAT_JOURNAL } from './bot-turn-rows'
import { endBotTurnMemory } from './bot-turn-end-memory'
import { botRulesBlock, readBotHomeFiles } from './bot-preamble'
import { botTurnFirstRunRules, carriesBotFirstRunRules } from './bot-turn-first-run'
import type { BotHomeFilesystem } from './bot-home'
import { type BotMemoryRecord, createBotMemoryRecord } from './bot-memory-record'
import type { BotTurnGivenStore } from './bot-turn-given-store'

export { BOT_MEMORY_UPDATED_NOTE } from '../../shared/bots/bot-memory-updated-note'

export type { BotTurnContext, BotFirstRun } from './bot-turn-context-types'

const NO_FIRST_RUN: BotFirstRun = { active: () => false, turnReplied: () => null }
const noteContextKeys = (note: BotTurnNote | null) => ({
  ...(note?.idleKey ? { idleItems: note.idleKey } : {}),
  ...(note?.turns ? { personTurns: note.turns } : {})
})

export function createBotTurnContext(
  fs: Pick<BotHomeFilesystem, 'readText' | 'replaceText' | 'writeText'> &
    Partial<Pick<BotHomeFilesystem, 'listNames' | 'statFile' | 'makeDirectory' | 'fileMissing'>>,
  /** A new bot's first run in a session: its rules ride each turn there, until the owner's turn ends. */
  firstRun: BotFirstRun = NO_FIRST_RUN,
  /** Any conversation's rows, so a turn end hears of outside turns still running beside it. */
  chats = NO_BOT_CHAT_JOURNAL,
  /** Which worker a turn's conversation handed its code work to. */
  workNote: (
    sessionId: string,
    message: AgentJournalMessageItem
  ) => Promise<string | null> = async () => null,
  /** Each bot's MEMORY.md as Orca last recorded it, which Forget also updates. */
  record: Pick<
    BotMemoryRecord,
    'started' | 'version' | 'changedBesides' | 'removedSince' | 'after' | 'noted' | 'history'
  > = createBotMemoryRecord(fs),
  linkedSkills: BotTurnLinkedSkills = NO_BOT_TURN_LINKED_SKILLS,
  /** What the bot's other chats did lately, as this turn's message may hear of it. */
  recentChats: (
    botId: string,
    sessionId: string
  ) => Promise<BotRecentChatsSection | null> = async () => null,
  /** Idle work for this chat and, outside automation runs, its owner-question reminders. */
  unansweredQuestionNote: BotTurnNoteRead = async () => null,
  /** Current metadata, so a rename also reaches an already-running chat. */
  currentBotName: (botId: string) => string | null = () => null,
  turnEndWaitMs?: number,
  currentLane: (sessionId: string) => BotLane | undefined = () => undefined,
  givenStore?: BotTurnGivenStore,
  currentRulesBlock?: (botId: string, sessionId: string) => string | null
): BotTurnContext {
  const readTopics = (folder: string): Promise<BotMemoryTopics> => readBotMemoryTopics(fs, folder)
  const given = new Map<string, Given>()
  const compactions = new Map<string, number>()
  const compactionGeneration = (sessionId: string) => compactions.get(sessionId) ?? 0
  const preLaunch = new Map<
    string,
    { soul: string | null; rules: string | null; skills: string | null }
  >()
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
  const turnEnd = createBotTurnEndWait(given, turnEndWaitMs)
  const firstRunEnd = createBotTurnEndWait(given, turnEndWaitMs)
  const storedAfterTurn = async (sessionId: string) => {
    await Promise.all([turnEnd.stored(sessionId), firstRunEnd.stored(sessionId)])
    return given.get(sessionId)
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
    warmPersisted: async () => givenStore?.load(),
    launched: (
      sessionId,
      botId,
      folder,
      files,
      delivered,
      orcaRules,
      resumed,
      recordedKeys,
      options
    ) => {
      if (!resumed) {
        turnEnd.clear(sessionId)
        firstRunEnd.clear(sessionId)
        givenStore?.delete(sessionId)
        preLaunch.delete(sessionId)
      }
      const prior = given.get(sessionId)
      const persisted = resumed ? givenStore?.get(sessionId) : undefined
      if (resumed) {
        preLaunch.set(sessionId, {
          soul: persisted?.soulHash ?? prior?.soul ?? null,
          rules: persisted?.rulesHash ?? orcaRules.recorded ?? prior?.orcaRules.held ?? null,
          skills: prior?.skills ?? null
        })
      }
      record.started(botId, files.memory)
      const next = launchedBotTurnGiven({
        botId,
        folder,
        files,
        delivered,
        memoryDelivered: options?.memoryDelivered,
        memoryRecord: record.version(botId),
        skillProjects: linkedProjectsKey(
          linkedSkills.launchScanned(sessionId),
          linkedSkills.launchDisabledSkills?.(sessionId)
        ),
        orcaRules,
        prior,
        persisted,
        recordedKeys,
        resumed
      })
      given.set(sessionId, next)
      persistEntry(sessionId, next)
      // A resumed conversation keeps the memory/ it saw, so its first turn tells what changed since.
      // Otherwise what memory/ held at launch is what the agent can have read; a turn before this lands
      // takes it.
      if (given.get(sessionId)?.topics) {
        return
      }
      void readTopics(folder).then((topics) => {
        if (given.get(sessionId)?.topics === null) {
          update(sessionId, { topics })
        }
      })
    },
    linkedSkillsLaunched: (sessionId, section, delivered) =>
      update(sessionId, { skillsNow: section, skills: delivered ? fingerprint(section) : null }),
    // A worker's report or an attachment starts turns too; outside changes to the bot's files and the
    // skills replacement must not wait for a person's words.
    launchedInstructions: (sessionId) => {
      const entry = given.get(sessionId)
      const instructions = entry && botLaunchedInstructions(entry.orcaRules)
      return entry && instructions
        ? { ...instructions, botContextKeys: entry.launchedHomeKeys }
        : null
    },
    compacted: (sessionId) => {
      compactions.set(sessionId, (compactions.get(sessionId) ?? 0) + 1)
      const entry = given.get(sessionId)
      if (entry) {
        update(sessionId, clearedBotTurnFiles(entry))
      }
    },
    compactionGeneration,
    instructionsFrozen: (sessionId) => {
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
    },
    launchUpdate: async (sessionId, message, held) => {
      const stored = await storedAfterTurn(sessionId)
      if (!stored) {
        return null
      }
      const gen = compactions.get(sessionId) ?? 0
      update(sessionId, rewoundBotTurnFiles(stored, held))
      const recorded = given.get(sessionId) ?? stored
      const receiptVersion = record.version(stored.botId)
      const [entry, files, topics, unanswered] = await Promise.all([
        relinked(sessionId, stored),
        readBotHomeFiles(fs, stored.folder),
        readTopics(stored.folder),
        unansweredQuestionNote(sessionId, stored.botId, message, undefined, recorded).catch(
          () => null
        )
      ])
      update(sessionId, {
        memoryAtStart: fingerprint(files.memory),
        receiptAtStart: { memory: files.memory, topics, version: receiptVersion },
        topicsAtStart: botMemoryTopicsKey(topics),
        ...(entry.topics ? {} : { topics })
      })
      const home = botTurnHomeUpdate(entry, files, topics, receiptVersion, false)
      const rules = carriesBotFirstRunRules(message)
        ? await botTurnFirstRunRules(fs, firstRun, sessionId, entry, files.soul)
        : null
      const skillsNow = skillsUpdate(entry)
      const text = [rules, ...home.updates, skillsNow?.text, unanswered?.text].filter(Boolean)
      const noteKeys = noteContextKeys(unanswered)
      const botContextKeys =
        home.contextKeys || Object.keys(noteKeys).length > 0
          ? { ...home.contextKeys, ...noteKeys }
          : undefined
      const taken = withNoteGiven(unanswered, () => {
        if ((compactions.get(sessionId) ?? 0) !== gen) {
          return
        }
        update(sessionId, {
          ...home.given(),
          ...(rules ? { firstRunRulesGiven: true } : {}),
          ...(skillsNow ? { skills: skillsNow.skills } : {}),
          ...noteKeys
        })
      })
      const plan =
        text.length === 0 && !unanswered
          ? null
          : {
              text: text.join('\n\n'),
              ...(home.note ? { note: home.note } : {}),
              ...(botContextKeys ? { botContextKeys } : {}),
              given: taken
            }
      return withOrcaRules(sessionId, entry, held, plan)
    },
    plan: async (sessionId, message, held, clientMessageId) => {
      const stored = await storedAfterTurn(sessionId)
      if (!stored) {
        return null
      }
      const gen = compactions.get(sessionId) ?? 0
      update(sessionId, rewoundBotTurnFiles(stored, held))
      const recorded = given.get(sessionId) ?? stored
      const receiptVersion = record.version(stored.botId)
      const [entry, files, work, topics, recent, unanswered] = await Promise.all([
        relinked(sessionId, stored),
        readBotHomeFiles(fs, stored.folder),
        workNote(sessionId, message).catch(() => null),
        readTopics(stored.folder),
        recentChats(stored.botId, sessionId).catch(() => null),
        unansweredQuestionNote(sessionId, stored.botId, message, clientMessageId, recorded).catch(
          () => null
        )
      ])
      update(sessionId, {
        memoryAtStart: fingerprint(files.memory),
        receiptAtStart: { memory: files.memory, topics, version: receiptVersion },
        topicsAtStart: botMemoryTopicsKey(topics),
        ...(entry.topics ? {} : { topics })
      })
      const home = botTurnHomeUpdate(entry, files, topics, receiptVersion, true)
      const skillsNow = skillsUpdate(entry)
      const rules = carriesBotFirstRunRules(message)
        ? await botTurnFirstRunRules(fs, firstRun, sessionId, entry, files.soul)
        : null
      const recentKey = recent ? fingerprint(recent.key) : null
      const others = recent && recentKey !== entry.recentChats ? recent.text : null
      const nextRecent =
        recentKey && recentKey !== entry.recentChats ? { recentChats: recentKey } : undefined
      const noteKeys = noteContextKeys(unanswered)
      const botContextKeys =
        home.contextKeys || nextRecent || Object.keys(noteKeys).length > 0
          ? { ...home.contextKeys, ...nextRecent, ...noteKeys }
          : undefined
      const workNotes = [work, unanswered?.text].filter(Boolean)
      const updates = [...home.updates, skillsNow?.text, others].filter(Boolean)
      if (updates.length === 0 && !rules && workNotes.length === 0 && !unanswered) {
        return withOrcaRules(sessionId, entry, held, null)
      }
      return withOrcaRules(sessionId, entry, held, {
        text: [...(rules ? [rules] : []), ...updates, ...workNotes].join('\n\n'),
        ...(home.note ? { note: home.note } : {}),
        ...(botContextKeys ? { botContextKeys } : {}),
        given: withNoteGiven(unanswered, () => {
          if ((compactions.get(sessionId) ?? 0) !== gen) {
            return
          }
          update(sessionId, {
            ...home.given(),
            ...(rules ? { firstRunRulesGiven: true } : {}),
            ...(recentKey ? { recentChats: recentKey } : {}),
            ...(skillsNow ? { skills: skillsNow.skills } : {}),
            ...noteKeys
          })
        })
      })
    },
    handedOver: (sessionId) =>
      markTurnActive(sessionId, { memoryAtStart: null, topicsAtStart: null, receiptAtStart: null }),
    turnRunning: (sessionId) => markTurnActive(sessionId),
    turnReplied: (sessionId, turnId, readItems) => {
      const entry = given.get(sessionId)
      const done = entry?.firstRunRulesGiven
        ? firstRun.turnReplied(entry.botId, sessionId, turnId, readItems)
        : null
      if (done) {
        firstRunEnd.track(sessionId, done)
      }
    },
    turnEnded: (sessionId, turnId, readItems, writeNote, _ended, recordBotContextKeys) => {
      const memory = { fs, chats, record, given, update, readTopics, compactionGeneration }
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
  }
}
