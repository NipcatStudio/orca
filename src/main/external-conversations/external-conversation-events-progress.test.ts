import { expect, it, vi } from 'vitest'
import type { AgentStatusIpcPayload } from '../../shared/agent-status/contracts/agent-status-ipc-payload'
import type { ExternalConversationLink } from '../../shared/connectors/external-conversation-link'
import { chatPaneKey, type ChatNews } from './external-conversation-chat'
import { ConversationEvents, type ConversationEventsDeps } from './external-conversation-events'
import type { ExternalConversationLinkStore } from './external-conversation-links'

const SESSION = 'chat-1'
const PANE = chatPaneKey(SESSION)
const TURN = 1_000
const FOLDER_ID = 'bot-home-1'

const LINK: ExternalConversationLink = {
  source: 'testchan',
  externalId: 'T1',
  sessionId: SESSION,
  paneKey: PANE,
  agent: 'claude',
  bot: { kind: 'bot', botId: 'bot-1' },
  createdAt: 1
}

function row(): AgentStatusIpcPayload {
  return {
    paneKey: PANE,
    state: 'working',
    prompt: '',
    connectionId: null,
    receivedAt: TURN,
    stateStartedAt: TURN,
    structuredHost: 'owned'
  }
}

function storeWith(link: ExternalConversationLink): ExternalConversationLinkStore {
  let folderRecord = { id: FOLDER_ID, externalConversations: [link] }
  return {
    getRepos: () => [],
    getWorktreeMeta: () => undefined,
    getAllWorktreeMeta: () => ({}),
    setWorktreeMeta: () => {},
    getFolderWorkspace: (id) => (id === FOLDER_ID ? folderRecord : undefined),
    getFolderWorkspaces: () => [folderRecord],
    updateFolderWorkspace: (id, patch) => {
      if (id === FOLDER_ID) {
        folderRecord = { ...folderRecord, ...patch }
      }
    }
  }
}

function deps(
  store: ExternalConversationLinkStore,
  overrides: Partial<ConversationEventsDeps> = {}
): ConversationEventsDeps {
  return {
    store,
    readHookRow: () => row(),
    onAgentPaneChange: () => () => {},
    pendingPrompt: () => null,
    pendingPrompts: () => [],
    openAsyncQuestionId: () => null,
    asyncQuestionOpener: () => null,
    promptStanding: () => 'unknown',
    onChatNews: () => () => {},
    chatTurnOrigin: () => 'delivery',
    chatTurnDelivered: () => true,
    chatTurnDelivery: () => undefined,
    chatTurnWaiting: () => false,
    runningTurnReported: () => false,
    workLinks: async () => [],
    progressFor: () => 'thinking',
    observeJournalPublications: () => () => {},
    latestRunningMessageText: async (_sessionId, role) =>
      role === 'reasoning' ? 'safe thought' : '',
    workerActivities: async () => null,
    promptsAudience: () => false,
    turnOpener: () => null,
    turnStartedAt: () => TURN,
    setTimer: (run, delay) => {
      const timer = setTimeout(run, delay)
      timer.unref?.()
      return { cancel: () => clearTimeout(timer) }
    },
    now: () => TURN,
    ...overrides
  }
}

it('observes progress for a turn adopted from a watch snapshot', async () => {
  const release = vi.fn()
  const observeJournalPublications = vi.fn(() => release)
  const events = new ConversationEvents(deps(storeWith(LINK), { observeJournalPublications }))
  const listener = vi.fn()
  const stop = events.watch(listener)
  expect(listener.mock.calls[0]?.[0]).toMatchObject({ kind: 'snapshot' })
  expect(observeJournalPublications).toHaveBeenCalledWith(SESSION, expect.any(Function))
  await Promise.resolve()
  await Promise.resolve()
  expect(listener.mock.calls.some(([event]) => event.kind === 'turn-progress')).toBe(true)
  stop()
})

it('releases the journal observer when the chat closes', async () => {
  let emitNews: ((news: ChatNews) => void) | undefined
  const release = vi.fn()
  const events = new ConversationEvents(
    deps(storeWith(LINK), {
      observeJournalPublications: () => release,
      onChatNews: (listener) => {
        emitNews = listener
        return () => {}
      }
    })
  )
  const stop = events.watch(vi.fn())
  await Promise.resolve()
  expect(release).not.toHaveBeenCalled()
  emitNews?.({ kind: 'closed', sessionId: SESSION })
  expect(release).toHaveBeenCalledTimes(1)
  stop()
})

it('rolls back the listener and release when the watch snapshot throws', () => {
  const unsubscribe = vi.fn()
  const releaseChats = vi.fn()
  const failingStore = {
    ...storeWith(LINK),
    getFolderWorkspaces: () => {
      throw new Error('snapshot failed')
    }
  }
  const events = new ConversationEvents(
    deps(failingStore, {
      onAgentPaneChange: () => unsubscribe,
      onChatNews: () => releaseChats
    })
  )
  expect(() => events.watch(() => {})).toThrow('snapshot failed')
  expect(unsubscribe).toHaveBeenCalledTimes(1)
  expect(releaseChats).toHaveBeenCalledTimes(1)
})

it('removes the pane subscription if chat news registration throws', () => {
  let panes = 0
  const events = new ConversationEvents(
    deps(storeWith(LINK), {
      onAgentPaneChange: () => {
        panes++
        return () => {
          panes--
        }
      },
      onChatNews: () => {
        throw new Error('news failed')
      }
    })
  )
  expect(() => events.watch(() => {})).toThrow('news failed')
  expect(panes).toBe(0)
  expect(
    events.tell({
      kind: 'turn-ended',
      conversation: LINK,
      worktreeId: FOLDER_ID,
      paneKey: PANE,
      turnId: TURN,
      stopReason: null,
      at: TURN
    })
  ).toBe(false)
  events.dispose()
  expect(panes).toBe(0)
})
