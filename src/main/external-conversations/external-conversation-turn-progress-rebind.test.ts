import { expect, it, vi } from 'vitest'
import type { AgentStatusIpcPayload } from '../../shared/agent-status/contracts/agent-status-ipc-payload'
import type { ExternalConversationLink } from '../../shared/connectors/external-conversation-link'
import { folderWorkspaceKey } from '../../shared/workspace/identity/workspace-scope'
import { chatPaneKey } from './external-conversation-chat'
import { findLinkForPane, type ExternalConversationLinkStore } from './external-conversation-links'
import { writeChatLink } from './external-conversation-link-writes'
import { ConversationTurnProgress } from './external-conversation-turn-progress'

const SESSION = 'chat-1'
const PANE = chatPaneKey(SESSION)
const FOLDER_ID = 'bot-home-1'
const WORKTREE_ID = folderWorkspaceKey(FOLDER_ID)
const TURN = 1_000
const row: Pick<AgentStatusIpcPayload, 'state' | 'mainAgent' | 'toolName' | 'toolInput'> = {
  state: 'working'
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

it('discards a stale reasoning read after the pane is rebound to another conversation', async () => {
  const first: ExternalConversationLink = {
    source: 'testchan',
    externalId: 'T1',
    sessionId: SESSION,
    paneKey: PANE,
    agent: 'claude',
    bot: { kind: 'bot', botId: 'bot-1' },
    createdAt: 1
  }
  const store = storeWith(first)
  let resolveFirst: ((value: string) => void) | undefined
  let firstCall = true
  const readTail = vi.fn((_sessionId: string, role: 'reasoning' | 'assistant') => {
    if (role !== 'reasoning') {
      return Promise.resolve('')
    }
    if (firstCall) {
      firstCall = false
      return new Promise<string>((resolve) => {
        resolveFirst = resolve
      })
    }
    return Promise.resolve('T2 thought')
  })
  const events: unknown[] = []
  const progress = new ConversationTurnProgress({
    emit: (event) => events.push(event),
    readHookRow: () => row,
    toldTurn: () => TURN,
    linkedFor: (pane) => findLinkForPane(store, pane),
    progressFor: () => 'thinking',
    observeJournalPublications: () => () => {},
    latestRunningMessageText: readTail
  })
  progress.observe(PANE)
  await Promise.resolve()
  expect(readTail).toHaveBeenCalledTimes(1)
  expect(findLinkForPane(store, PANE)?.link.externalId).toBe('T1')

  const rebound = writeChatLink(
    store,
    { source: 'testchan', externalId: 'T2' },
    {
      worktreeId: WORKTREE_ID,
      sessionId: SESSION,
      agent: 'claude',
      bot: { kind: 'bot', botId: 'bot-1' }
    },
    'second topic'
  )
  expect(rebound?.link.externalId).toBe('T2')
  resolveFirst?.('safe thought from T1')
  await Promise.resolve()
  await Promise.resolve()
  expect(events).toEqual([])

  progress.observe(PANE)
  await Promise.resolve()
  await Promise.resolve()
  expect(events).toHaveLength(1)
  expect(events[0]).toMatchObject({
    conversation: { externalId: 'T2' },
    reasoningTail: 'T2 thought'
  })
})
