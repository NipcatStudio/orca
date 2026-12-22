import { registerWatch } from './external-conversation-watch'
import { ConversationTurnProgress } from './external-conversation-turn-progress'
import { setPromptPublication } from './external-conversation-prompt-publication'
import type { ExternalConversationLink } from '../../shared/connectors/external-conversation-link'
import type { ConnectorActsFor } from '../../shared/connectors/connector-cloud-contract'
import { isAsyncQuestionPrompt } from './external-conversation-async-questions'
import { chatPaneKey, liveLinkAgent } from './external-conversation-chat'
import { ChatTurns } from './external-conversation-chat-turns'
import { findLinkForPane, type LinkedConversation } from './external-conversation-links'
import { conversationSnapshot } from './external-conversation-events-snapshot'
import { writeLinkFact } from './external-conversation-link-writes'
import { AnsweredPrompts } from './external-conversation-answered-prompts'
import { ShownPrompts } from './external-conversation-snapshot-prompts'
import { ConversationTurnActivity } from './external-conversation-turn-activity'
import { connectorReplyStampsOf } from '../../shared/agent-session/journal/journal-connector-reply-turn'
import { stampedRequests } from './external-conversation-turn-opener'
import { conversationPane, replyTargetOf, type ReplyTarget } from './external-conversation-types'
import type {
  ConversationEvent,
  ConversationEventsDeps,
  ConversationSnapshot,
  ConversationWatchListener
} from './external-conversation-event-types'
export type {
  ConversationEvent,
  ConversationEventsDeps,
  ConversationSnapshot,
  ConversationWatchListener
} from './external-conversation-event-types'

/** Linked chats' events: turn starts from their status rows, prompts and ends from their host's feed. */
export class ConversationEvents {
  private readonly listeners = new Set<ConversationWatchListener>()
  private readonly chats: ChatTurns
  private readonly answered: AnsweredPrompts
  // What each told turn is doing, from its status row's tool.
  private readonly activity: ConversationTurnActivity
  // Live progress for sources that asked for it (never subscribed to journals unless thinking).
  private readonly progress: ConversationTurnProgress
  // Outlives a watch, so a reconnect never withdraws a prompt the chat still holds.
  private readonly shown = new ShownPrompts()
  private readonly confirmedAsync = new Map<string, string>()
  private release: (() => void) | null = null

  constructor(private readonly deps: ConversationEventsDeps) {
    this.answered = new AnsweredPrompts({
      ...deps,
      news: (news) => this.chats.news(news),
      emit: (event) => this.emit(event)
    })
    this.activity = new ConversationTurnActivity({
      ...deps,
      emit: (event) => this.emit(event),
      toldTurn: (paneKey) => this.chats.toldTurn(paneKey),
      linkedFor: (paneKey) => this.linkedFor(paneKey)
    })
    this.progress = new ConversationTurnProgress({
      ...deps,
      emit: (event) => this.emit(event),
      toldTurn: (paneKey) => this.chats.toldTurn(paneKey),
      linkedFor: (paneKey) => this.linkedFor(paneKey)
    })
    this.chats = new ChatTurns({
      ...deps,
      linkedFor: (paneKey) => this.linkedFor(paneKey),
      emit: (event) => this.emit(event),
      keepAdoptedTurn: ({ link, workspace }, adoptedTurn) => {
        try {
          writeLinkFact(deps.store, link, { adoptedTurn }, workspace)
        } catch (error) {
          // Only a restarted watch reads it back; this one keeps the adoption in memory.
          console.warn('[connector] could not keep an adopted turn on its link', error)
        }
      },
      turnEnded: (paneKey) => {
        const sid = this.linkedFor(paneKey)?.link.sessionId
        this.shown.forgetPane(paneKey, sid ? this.deps.openAsyncQuestionId(sid) : null)
        this.activity.forget(paneKey)
        this.progress.forget(paneKey)
      },
      shownAsyncPromptIds: (paneKey) => {
        const id = this.confirmedAsync.get(paneKey)
        const sid = id ? this.linkedFor(paneKey)?.link.sessionId : undefined
        const open = sid ? this.deps.openAsyncQuestionId(sid) : null
        // Keep delivery confirmation if the question was skipped/closed mid-turn (`!open`), but
        // do not strip an older question superseded by a newer still-open question (`open !== id`).
        return id && (!open || open === id) ? new Set([id]) : new Set()
      }
    })
  }

  watch(listener: ConversationWatchListener, watched?: () => void): () => void {
    if (!this.release) {
      this.release = registerWatch((cleanup) => {
        cleanup.defer(
          this.deps.onAgentPaneChange((change) => {
            // The turn's start first, then what that turn is doing.
            for (const watcher of [this.chats, this.activity, this.progress]) {
              watcher.observe(change.paneKey)
            }
            this.answered.settle(change.paneKey)
            if (this.chats.turnBusy(change.paneKey)) {
              this.syncAsync(change.paneKey)
            }
          })
        )
        cleanup.defer(
          this.deps.onChatNews(
            (news) => this.answered.tell(news),
            (sessionId, revision) => this.activity.observe(chatPaneKey(sessionId), revision)
          )
        )
      })
    }
    return registerWatch((cleanup) => {
      this.listeners.add(listener)
      cleanup.defer(() => {
        if (this.listeners.delete(listener) && this.listeners.size === 0) {
          this.dispose()
        }
      })
      // Subscribe before reading the snapshot to avoid losing intervening changes.
      const snapshot = this.snapshot()
      // Chats closed or unlinked while nothing watched leave no turn dates behind.
      this.chats.dates.retain(new Set(snapshot.conversations.map(({ paneKey }) => paneKey)))
      this.answered.saw(snapshot)
      listener(snapshot)
      this.chats.workers.watched(snapshot.conversations)
      for (const { paneKey } of snapshot.conversations) {
        this.progress.observe(paneKey)
      }
      watched?.()
    })
  }

  linked({ workspace, link }: LinkedConversation, actsFor?: ConnectorActsFor): void {
    this.progress.forget(link.paneKey)
    this.emit({
      kind: 'linked',
      ...conversationPane(link, workspace.worktreeId),
      agent: liveLinkAgent(this.deps.agentOf, link),
      ...(actsFor ? { actsFor } : {})
    })
    this.chats.joined(link.paneKey, link.sessionId)
    this.progress.observe(link.paneKey)
  }

  /** A link dropped because its chat is gone. */
  unlinked({ workspace, link }: LinkedConversation): void {
    this.shown.forgetConversation(link)
    this.confirmedAsync.delete(link.paneKey)
    this.chats.dates.forget(link.paneKey)
    this.activity.forget(link.paneKey)
    this.progress.forget(link.paneKey)
    this.emit({ kind: 'unlinked', ...conversationPane(link, workspace.worktreeId) })
  }

  /** Records that a connector posted an interactive card for `promptId` in `paneKey`. */
  confirmAsyncShown(paneKey: string, promptId: string): void {
    this.confirmedAsync.set(paneKey, promptId)
  }

  /** A delivery an already linked chat took. */
  delivered(link: ExternalConversationLink): void {
    this.chats.delivered(link.paneKey, link.sessionId)
    this.progress.observe(link.paneKey)
  }

  /** Marks a typed connector reply at admission so a closed async card reads "Answered here". */
  noteConversationReply(paneKey: string): () => void {
    return this.answered.noteConversationReply(paneKey)
  }

  /** Before a connector answers a prompt; call the result if the answer didn't land. */
  answering(paneKey: string, promptId: string): () => void {
    const { generation } = this.shown
    const restoreAnswered = this.answered.answering(paneKey, promptId)
    const restoreShown = this.shown.take(paneKey, promptId)
    // An answer that lands after an account reset restores nothing of the old account.
    return () => {
      if (generation === this.shown.generation && restoreShown()) {
        restoreAnswered()
      }
    }
  }

  /** The last watch went: what the chat's turns were is read afresh next time; shown prompts stay. */
  dispose(): void {
    const release = this.release
    this.release = null
    this.listeners.clear()
    try {
      release?.()
    } finally {
      this.chats.clear()
      this.activity.clear()
      this.progress.clear()
      this.answered.clear()
      this.confirmedAsync.clear()
      if (release) {
        this.deps.onWatchDisposed?.()
      }
    }
  }

  /** A source stopped asking for progress: release its journal observers and pending timers. */
  forgetProgressSource(source: string): void {
    this.progress.forgetSource(source)
  }

  /** Signed out or another account: nothing the last one was told carries over. */
  reset(): void {
    this.dispose()
    this.chats.reset()
    this.shown.reset()
  }

  private snapshot(): ConversationSnapshot {
    return conversationSnapshot(
      this.deps,
      this.chats,
      this.shown,
      (target, link, id, cursor) => this.publishPrompt(target, link, id, cursor),
      (link) => this.answersOf(link)
    )
  }

  /** Whether a turn is running or settling its end on `paneKey`. */
  turnBusy(paneKey: string): boolean {
    return this.chats.turnBusy(paneKey)
  }

  /** Where this chat's agent replies: its conversation and the turn it is in, as turn events name it. */
  replyTarget(paneKey: string): ReplyTarget | null {
    const linked = this.linkedFor(paneKey)
    const opener = linked && this.deps.turnOpener(linked.link.sessionId)
    return linked && replyTargetOf(linked, this.chats.turnOf(paneKey), opener)
  }

  private linkedFor(paneKey: string): LinkedConversation | null {
    return findLinkForPane(this.deps.store, paneKey)
  }

  /** A turn end told from outside the chats' feed (one the Slack mirror held); false with no watcher. */
  tell(event: Extract<ConversationEvent, { kind: 'turn-ended' }>): boolean {
    if (this.listeners.size === 0) {
      return false
    }
    this.emit(event)
    return true
  }

  private publishPrompt(
    target: Parameters<typeof setPromptPublication>[0],
    link: ExternalConversationLink,
    promptId: string,
    withCursor: boolean
  ): void {
    const cursor = withCursor ? () => this.deps.promptCursor?.(link, promptId) : undefined
    const onDelivered = (delivered: Parameters<typeof isAsyncQuestionPrompt>[0]) => {
      if (
        isAsyncQuestionPrompt(delivered) &&
        this.listeners.size > 0 &&
        this.linkedFor(link.paneKey)?.link.sessionId === link.sessionId
      ) {
        this.confirmAsyncShown(link.paneKey, promptId)
      }
    }
    setPromptPublication(target, this.shown.offer(link, promptId, cursor, onDelivered))
  }

  private syncAsync(paneKey: string, force = false): void {
    const linked = this.linkedFor(paneKey)
    if (!linked) {
      return
    }
    // Never emit a previous turn's open question once a newer turn has opened (e.g. a typed reply
    // after restart while its user message is still pending delivery).
    const turnOpener = this.deps.turnOpener(linked.link.sessionId)
    const askOpener = this.deps.asyncQuestionOpener(linked.link.sessionId)
    if (turnOpener && askOpener && turnOpener.itemId !== askOpener.itemId) {
      return
    }
    const pending = this.deps.pendingPrompt(linked.link)
    const prompt =
      pending && isAsyncQuestionPrompt(pending) ? this.chats.shownPrompt(linked, false) : null
    if (
      prompt &&
      isAsyncQuestionPrompt(prompt) &&
      (force || !this.answered.isShownOrTold(paneKey, prompt.promptId))
    ) {
      this.emit({
        kind: 'prompt',
        ...conversationPane(linked.link, linked.workspace.worktreeId),
        prompt
      })
    }
  }

  /** The requests the chat's running turn answers. */
  private answersOf(link: ExternalConversationLink): Pick<ConversationEvent, 'answers'> {
    const opener = link.source === 'lark' ? this.deps.turnOpener(link.sessionId) : null
    return opener
      ? { answers: stampedRequests(connectorReplyStampsOf(opener, [opener]), link) }
      : {}
  }

  private emit(told: ConversationEvent): void {
    const running = ['turn-started', 'activity', 'prompt'].includes(told.kind)
    const link = running ? this.linkedFor(told.paneKey)?.link : undefined
    const event = link ? { ...told, ...this.answersOf(link) } : told
    this.answered.saw(event)
    if (event.kind === 'turn-started') {
      this.confirmedAsync.delete(event.paneKey)
    }
    if (event.kind === 'prompt') {
      if (event.answered || event.closed) {
        this.shown.forgetPrompt(event.paneKey, event.prompt.promptId)
      } else {
        const linked = this.linkedFor(event.paneKey)
        if (linked) {
          this.publishPrompt(event, linked.link, event.prompt.promptId, true)
        }
      }
    }
    for (const listener of this.listeners) {
      // Isolate listener failures so other watchers still receive the event.
      try {
        listener(event)
      } catch (error) {
        console.error('[connector] watch listener threw', error)
      }
    }
    if (event.kind === 'turn-ended') {
      this.syncAsync(event.paneKey, true)
    }
  }
}
