import type { BotWorkChoices } from '#shared/bots/settings/bot-work-choices'
import { botWorkChoiceTexts } from '#shared/bots/settings/bot-work-choice-texts'
import type { Automation } from '../../shared/automations/automation-definition'
import type { AutomationRun } from '../../shared/automations/history/automation-run'
import { onceDueAt } from '../../shared/automation-once'
import { automationRunMemoryLabel } from '../bots/turns/bot-turn-source'
import { automationRunOperationId } from './launch/automation-run-operation'
import type { Bot } from '../../shared/bot-types'
import { automationActsFor, type BotHomeOf } from '../../shared/bots/chats/bot-home-of'
import type { BotConversationActsFor } from '../runtime/orchestration/db/bot-requests/bot-conversation-acts-for-store'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { botForFreshRun } from './bot-run-target'
import type { AutomationBotLauncher, AutomationLaunch } from './launch/automation-launch'
import type { BotRunCompletion, BotRunResult } from '../bots/runs/bot-run-results'
import type { BotRunSend, BotTurnWatch } from '../bots/runs/bot-run-turn-watch'
import {
  automationDeadlinePrompt,
  automationEventAsker,
  automationRunPrompt
} from './automation-event-prompt'
import { withAutomationRerunContext } from './automation-rerun'
import {
  resolveBotAutomationThreadResults,
  resolveBotAutomationThreadRoute,
  type BotRunThreads,
  type ThreadRoute
} from './bot-automation-thread-routing'
import { captureAutomationRunMessage } from './automation-run-message-capture'
import type { BotRunFields } from '../bots/runs/bot-run-message-body'
import type { AgentJournalAutomationRunNotStartedItem } from '../../shared/agent-journal-orca-card-items'
import { BotSessionRefusedError } from '../bots/chats/bot-session-refused-error'
import { watchAndDeliverBotRun } from './bot-run-watch-delivery'
import { sliceAtCodeUnitLimit } from '../../shared/text/surrogate-safe-text-slice'
import { errorMessage } from '../../shared/errors/error-message'

export type { BotRunThreads }

/** Where a bot run's prompt goes; each resolves to the structured session and message that took it. */
export type BotAutomationSessions = {
  /** A new conversation in the bot's home, opened by the text; `sessionId` when the caller names it first. */
  startConversation(
    bot: Bot,
    input: {
      text: string
      title: string
      sessionId?: string
      run?: BotRunFields
      /** Admission after session preparation, right before its opening message; throws to refuse. */
      beforeFirstMessage?: () => void | Promise<void>
      /** Asked synchronously right before delivery can start; false withdraws the message. */
      beforeDelivery?: () => boolean
      /** Recorded before the conversation starts. */
      actsFor: BotConversationActsFor
    }
  ): Promise<BotRunSend>
  /** One of the agent's chats by its id from `orca bot chats`; when it is gone, the `homeIfGone` Home
   *  Chat, else refused. */
  sendToBotChat(
    bot: Bot,
    chatId: string,
    text: string,
    run?: BotRunFields,
    homeIfGone?: BotHomeOf
  ): Promise<BotRunSend>
  /** A chat of the bot's by its session, behind its running turn. */
  sendToSession(bot: Bot, sessionId: string, text: string, run?: BotRunFields): Promise<BotRunSend>
  /** Stops the agent of a finished run's own conversation now, unless someone watches it or it owes
   *  work; replying later resumes it. Never rejects. */
  release(sessionId: string, reconcile?: BotRunReconcile): Promise<void>
  /** That person's Home Chat, created on first use. */
  sendToChat(bot: Bot, home: BotHomeOf, text: string, run?: BotRunFields): Promise<BotRunSend>
  /** Whose Home an automation's "chat" runs use. */
  homeOf(bot: Bot, target: Automation['bot']): BotHomeOf
  /** Rolls over an over-budget periodic scheduled `runsIn: 'chat'` lane when all safety guards pass. */
  rollOverScheduledChatLane?(
    bot: Bot,
    automation: Automation,
    run: Pick<AutomationRun, 'trigger'>,
    destination: { chosenChat?: string; home: BotHomeOf },
    gateOpen?: () => boolean
  ): Promise<{ chatId?: string; carryoverSummary: string | null } | null>
}

/** Closes the usage-limited chats of the automation's runs that this finished run supersedes. */
export type BotRunReconcile = {
  automationId: string
  bot: Bot
  scheduledFor: number
  /** A Rerun also supersedes the chats of its own occurrence. */
  rerun: boolean
  succeeded: boolean
}

/** How a bot run ends: watch its turn from before the prompt is sent, then deliver its result. */
export type BotRunResults = {
  watch(): Promise<BotTurnWatch>
  deliver(result: BotRunResult): Promise<BotRunCompletion>
  /** Its session refused the prompt or couldn't open, so no turn began. With `notStarted`, the chat
   *  the run was meant for (else the bot's Chat) shows the card. */
  couldNotStart(
    bot: Bot,
    automation: Pick<Automation, 'name' | 'bot'>,
    notStarted?: { destination: BotRunChat; card: AgentJournalAutomationRunNotStartedItem }
  ): void
}

/** The chat a run's prompt goes to: a session, one of the bot's chats by id, or its Chat (also where a
 *  run's new conversation is reported when it never opened). */
export type BotRunChat =
  | { kind: 'session'; sessionId: string }
  | { kind: 'bot-chat'; chatId: string }
  | { kind: 'chat' }

// Shown word for word; bounded like the chat's other recorded errors.
const MAX_NOT_STARTED_ERROR_LENGTH = 2000

/** The run completes when the turn its prompt started ends, after its result is delivered. */
export function createBotAutomationDispatcher(
  sessions: BotAutomationSessions,
  results: BotRunResults,
  threads: BotRunThreads | undefined,
  /** How the bot works now, the host's default included. */
  workChoices: (bot: Bot) => BotWorkChoices
): AutomationBotLauncher {
  return async ({ automation, run, target, gate }) => {
    const asker = run.event ? automationEventAsker(run.event, target.bot.members) : null
    const onceDue = onceDueAt(automation)
    const prompt =
      onceDue !== null && run.trigger === 'scheduled'
        ? automationDeadlinePrompt(
            automation.prompt,
            onceDue,
            Boolean(automation.on?.length),
            automation.once?.by === undefined,
            botWorkChoiceTexts(workChoices(target.bot)).questions.expiredWait
          )
        : automationRunPrompt(automation.prompt, run.event, asker)
    let text = withAutomationRerunContext(prompt, run)
    const { runsIn } = target
    const savedChat = automation.bot?.chat?.sessionId
    // A teammate's automation acts for them in every mode; the event stays content.
    const actsFor = automationActsFor(target.bot, automation.bot)
    const home = sessions.homeOf(target.bot, automation.bot)
    const saved = automation.bot?.resultsTo ?? 'chat'
    const route: ThreadRoute =
      saved === 'thread'
        ? await resolveBotAutomationThreadRoute(threads, run, runsIn)
        : { kind: 'take' }
    const ownsChat = route.kind === 'take' && runsIn === 'new'
    const rolled =
      route.kind !== 'owner' && runsIn === 'chat' && gate.open()
        ? await Promise.resolve(
            sessions.rollOverScheduledChatLane?.(
              target.bot,
              automation,
              run,
              { chosenChat: savedChat, home },
              gate.open
            )
          ).catch(() => null)
        : null
    if (rolled?.carryoverSummary) {
      text = `${text}\n\n[Previous run takeaway]: ${rolled.carryoverSummary}`
    }
    const chosenChat = savedChat ? (rolled?.chatId ?? savedChat) : undefined
    const automationRun = captureAutomationRunMessage(automation, run, text, asker)
    gate.check()
    let runBot = target.bot
    // Built once: the chat's admission may hand it to the run before the send returns.
    let launch: AutomationLaunch | undefined
    // The run took the launch's completion, so its turn watch alone reports how the run ends.
    let handedOff = false
    let completion: AutomationLaunch['completion']
    const launchFor = (send: BotRunSend): AutomationLaunch => {
      if (launch) {
        return launch
      }
      // A run in the owning chat waits behind its running turn, so its result is posted through the
      // owning conversation, never by marking a turn that may be another's.
      const resultsTo =
        route.kind === 'owner' || route.kind === 'post'
          ? 'thread'
          : saved === 'thread'
            ? resolveBotAutomationThreadResults(
                threads,
                run,
                {
                  worktreeId: target.workspaceId,
                  sessionId: send.sessionId,
                  agent: runBot.agent,
                  bot: { kind: 'bot', botId: runBot.id }
                },
                run.title
              )
            : saved
      launch = {
        sessionKind: 'chat',
        workspaceId: target.workspaceId,
        workspaceDisplayName: target.bot.name,
        terminalSessionId: null,
        chatSessionId: send.sessionId,
        ...(ownsChat ? { startedChatSessionId: send.sessionId } : {}),
        // Started once the run takes it, so a send refused after admission ends the run one way.
        get completion() {
          handedOff = true
          completion ??= watch()
          return completion
        }
      }
      const watch = () =>
        watchAndDeliverBotRun({
          turns,
          send,
          results,
          sessions,
          automation,
          run,
          bot: runBot,
          runsIn,
          resultsTo,
          ...(route.kind === 'take' ? {} : { threadPost: route.conversation }),
          ownsConversation: route.kind === 'take' && runsIn === 'new',
          isOpen: gate.open
        })
      return launch
    }
    const fields: BotRunFields = {
      memorySource: automationRunMemoryLabel(automation.name, run.event),
      ...(run.triggeredBy ? { triggeredBy: run.triggeredBy } : {}),
      ...(automationRun ? { automationRun } : {}),
      messageId: automationRunOperationId(run, 'run-message'),
      beforeDelivery: gate.open,
      admitted: (send) => gate.accept(launchFor(send))
    }
    // A new conversation that never opened has no chat to show why: the bot's Chat does.
    const destination: BotRunChat =
      route.kind === 'owner'
        ? { kind: 'session', sessionId: route.chat.sessionId }
        : runsIn === 'chat' && chosenChat
          ? { kind: 'bot-chat', chatId: chosenChat }
          : { kind: 'chat' }
    // Listens on the whole chat host, so nothing that can stall or reject runs before the try below.
    const turns = await results.watch()
    // A stalled send may never return, so withdrawal itself lets go of a watch no run took.
    gate.signal.addEventListener('abort', () => handedOff || turns.dispose(), { once: true })
    let send: BotRunSend
    try {
      gate.check()
      if (runsIn === 'new' && route.kind === 'take' && !automation.bot?.agentSetup) {
        runBot = botForFreshRun(target, getStructuredAgentSessionHost()?.deps.store)
      }
      send =
        destination.kind === 'session'
          ? await sessions.sendToSession(target.bot, destination.sessionId, text, fields)
          : destination.kind === 'bot-chat'
            ? await sessions.sendToBotChat(
                target.bot,
                destination.chatId,
                text,
                fields,
                automation.bot?.chat?.homeIfGone ? home : undefined
              )
            : runsIn === 'chat'
              ? await sessions.sendToChat(target.bot, home, text, fields)
              : await sessions.startConversation(runBot, {
                  text,
                  title: run.title,
                  run: fields,
                  beforeDelivery: gate.open,
                  actsFor: {
                    actsFor,
                    ...(run.triggeredBy ? { triggeredBy: run.triggeredBy } : {}),
                    automationId: automation.id
                  }
                })
    } catch (error) {
      // The run already took this launch: its turn watch reports the refused send.
      if (handedOff) {
        throw error
      }
      turns.dispose()
      // A withdrawn run already failed and its owner already heard; its chat gets no card.
      if (!gate.open()) {
        throw error
      }
      results.couldNotStart(
        target.bot,
        automation,
        automationRun && {
          destination,
          card: {
            kind: 'automation-run-not-started',
            run: automationRun,
            actsFor,
            error: sliceAtCodeUnitLimit(errorMessage(error), MAX_NOT_STARTED_ERROR_LENGTH),
            ...(error instanceof BotSessionRefusedError ? { refusal: error.data.refusal } : {}),
            text,
            at: Date.now()
          }
        }
      )
      throw error
    }
    // A new conversation whose opening message was withdrawn has no turn to watch.
    if (!gate.open()) {
      turns.dispose()
      gate.check()
    }
    return launchFor(send)
  }
}
