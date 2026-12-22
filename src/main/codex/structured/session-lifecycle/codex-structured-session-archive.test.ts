import { expect, it } from 'vitest'
import {
  asRuntime,
  botLoc,
  makeBot
} from '../../../bots/chats/bot-finished-chat-close.test-fixture'
import { isExclusiveAutomationChat } from '../../../bots/bot-automation-chat-ownership'
import { withCatalogReads } from '../../../runtime/construction/test-context/catalog-reads-fixture'
import { setStructuredAgentSessionHost } from '../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { StructuredAgentSessionAdapterRouter } from '../../../native-chat/agent-session-wire/providers/structured-agent-session-adapter-router'
import { claudeAndCodexAgents } from '../../../native-chat/agent-session-wire/providers/testing/structured-agent-session-adapter-router.test-fixture'
import { deleteOrcaChat } from '../../../native-chat/chat-deletion/orca-chat-delete'
import { CodexSharedServerPool } from '../../app-server/shared-servers/codex-shared-server-pool'
import {
  chat,
  fakeCodex,
  launch,
  startThread,
  withKnownVersion
} from '../../app-server/shared-servers/codex-shared-server-pool-fixture'
import { toCodexAppServerResponseError } from '../../app-server/codex-app-server-request-error'
import { CodexStructuredSessionAdapter } from './codex-structured-session-adapter'
import { createQueuedMessageTestRig } from '../../../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'
import { eventually } from '../../../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig-provider.test-fixture'
import { HOST_TEST_SESSION as sessionId } from '../../../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'

const threadId = 'thread-1'

async function conversation(
  worker: boolean,
  failure?: string,
  shared = false,
  optionsForTest: {
    slowUnload?: boolean
    deletingAtAcquire?: boolean
    botRuntime?: ReturnType<typeof asRuntime>
  } = {}
) {
  const { connect, servers } = fakeCodex('ends', 'exited', true, {
    deferUnloads: optionsForTest.slowUnload
  })
  const archives: unknown[] = []
  let archived = false
  const open: typeof connect = async (input, handlers) => {
    const connection = await connect(input, handlers)
    const server = servers.at(-1)!
    const request = connection.request
    connection.request = async (method, params, options) => {
      if (method === 'thread/archive') {
        archives.push({ params, writer: server.hasWriter(threadId), closed: connection.closed })
        if (optionsForTest.slowUnload && server.hasWriter(threadId)) {
          setTimeout(() => server.finishUnload(threadId), 125)
          throw toCodexAppServerResponseError(method, {
            code: -32600,
            message: 'thread thread-1 already has an active writer'
          })
        }
        if (failure) {
          throw toCodexAppServerResponseError(method, { code: -32600, message: failure })
        }
        archived = true
      }
      if (method === 'thread/resume' && archived) {
        throw toCodexAppServerResponseError(method, {
          code: -32600,
          message: `session ${threadId} is archived`
        })
      }
      if (method === 'thread/unarchive') {
        archived = false
      }
      return request(method, params, options)
    }
    return connection
  }
  const pool = withKnownVersion(
    new CodexSharedServerPool(
      open,
      async () => true,
      () => undefined
    )
  )
  const adapter = new CodexStructuredSessionAdapter({
    resolveLaunch: async () => {
      if (optionsForTest.deletingAtAcquire) {
        await router.prepareChatDelete(sessionId)
      }
      return { ...launch(), codexHome: null, resumeThreadId: servers.length ? threadId : null }
    },
    readProcessStartTime: async () => 1,
    openConnection: (input, handlers) =>
      shared
        ? pool.open(launch(), handlers ?? {}, { sessionId, skillRoots: [] })
        : open(input, handlers)
  })
  const router = new StructuredAgentSessionAdapterRouter(
    claudeAndCodexAgents({ codex: adapter, claude: adapter }),
    () => adapter.closeAll()
  )
  const { botRuntime } = optionsForTest
  const rig = await createQueuedMessageTestRig({
    ...(botRuntime ? { location: botLoc() } : {}),
    probeOwner: async () => ({ outcome: 'pid-absent' }),
    hostDeps: {
      adapter: router,
      isAutomationSession: (record, store) =>
        botRuntime ? isExclusiveAutomationChat(botRuntime, record, store, worker) : worker
    }
  })
  const finish = async (index = 0, beforeRelease?: () => Promise<void>) => {
    const prompt = `work-${index}`
    const sent = rig.send(prompt, undefined, {
      fence: rig.store.getConversation(sessionId)!.currentFence
    })
    expect(await sent.result).toMatchObject({ ok: true })
    await eventually(() =>
      expect(
        servers.flatMap((server) => server.requests).filter(({ method }) => method === 'turn/start')
      ).toHaveLength(index + 1)
    )
    const notify = servers.at(-1)!.handlers.onNotification!
    const turnId = `turn-${index}`
    const item = { type: 'userMessage', id: `user-${index}`, clientId: sent.id, content: [] }
    notify('turn/started', { threadId, turn: { id: turnId, status: 'inProgress' } })
    notify('item/started', { threadId, turnId, item })
    notify('item/completed', { threadId, turnId, item })
    notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } })
    await eventually(() =>
      expect(rig.store.getRecord(sessionId)?.lastTurn).toMatchObject({ prompt, state: 'settled' })
    )
    await rig.host.flushStreamedEvents(sessionId)
    await beforeRelease?.()
    if (!rig.store.getRecord(sessionId)) {
      return
    }
    await rig.host.releaseIdleSession(sessionId)
    expect(rig.store.getRecord(sessionId)?.lease.claimStatus).toBe('released')
  }
  return { ...rig, finish, archives, servers, pool, archived: () => archived }
}

it.each([
  ['ordinary chat', false, undefined, 0],
  ['worker', true, undefined, 2],
  ['busy writer', true, `thread ${threadId} already has an active writer`, 2],
  ['unsupported', true, 'method not found', 1],
  ['failed', true, 'storage error', 1]
] as const)(
  'releases the lease without archiving a live writer (%s)',
  async (_, worker, failure, count) => {
    const rig = await conversation(worker, failure)
    try {
      await rig.finish()
      if (worker && !failure) {
        expect(await rig.host.history({ sessionId, direction: 'tail' })).toMatchObject({ ok: true })
        await rig.finish(1)
        expect(rig.servers[1]?.requests).toContainEqual({
          method: 'thread/unarchive',
          params: { threadId }
        })
      }
      expect(rig.archives).toEqual(
        Array.from({ length: count }, () => ({
          params: { threadId },
          writer: false,
          closed: false
        }))
      )
    } finally {
      await rig.dispose()
    }
  }
)

it('archives a worker with a visible tab only after the viewer leaves', async () => {
  const botRuntime = asRuntime({
    parts: {
      chats: { chatTabPeople: () => ['owner', 'teammate'] },
      bots: { getExternalConversationSeam: () => null },
      host: {
        requireStore: () =>
          withCatalogReads({
            getBots: () => [makeBot()],
            getBotLanes: () => ({ lanes: [] })
          })
      }
    }
  })
  const rig = await conversation(true, undefined, false, { botRuntime })
  try {
    await rig.finish(0, async () => {
      await rig.host.tabs.setSessionTabVisibility(sessionId, true)
      expect(rig.store.isSessionTabVisible(sessionId)).toBe(true)
      const unsubscribe = await rig.host.subscribe({ id: 'viewer', sessionId, emit: () => {} })
      await rig.host.releaseIdleSession(sessionId)
      expect(rig.store.getRecord(sessionId)?.lease.claimStatus).toBe('live')
      expect(rig.archives).toEqual([])
      unsubscribe()
    })
    expect(rig.archives).toEqual([{ params: { threadId }, writer: false, closed: false }])
  } finally {
    await rig.dispose()
  }
})

it.each([false, true])(
  'archives only the released shared thread unless deleting it (delete=%s)',
  async (deleting) => {
    const rig = await conversation(true, undefined, true)
    const other = await rig.pool.open(launch(), chat().handlers, {
      sessionId: 'other',
      skillRoots: []
    })
    try {
      await rig.finish(0, async () => {
        expect(await startThread(other)).toBe('thread-2')
        if (deleting) {
          await rig.host.deps.adapter.prepareChatDelete?.(sessionId)
        }
      })
      const server = rig.servers[0]!
      expect(server.hasWriter('thread-2')).toBe(true)
      expect(server.requests.filter(({ method }) => method === 'thread/archive')).toEqual(
        deleting ? [] : [{ method: 'thread/archive', params: { threadId } }]
      )
    } finally {
      await other.close()
      await rig.dispose()
    }
  }
)

it('waits for a shared writer to unload and restores and rearchives the same thread', async () => {
  const rig = await conversation(true, undefined, true, { slowUnload: true })
  try {
    await rig.finish()
    expect(rig.archived()).toBe(true)
    await rig.finish(1)
    expect(rig.archived()).toBe(true)
    expect(rig.servers).toHaveLength(1)
    expect(
      rig.servers[0]!.requests.filter(({ method }) =>
        ['thread/archive', 'thread/unarchive', 'thread/resume'].includes(method)
      ).map(({ method, params }) => [method, params?.threadId])
    ).toEqual([
      ['thread/archive', threadId],
      ['thread/unarchive', threadId],
      ['thread/resume', threadId],
      ['thread/archive', threadId]
    ])
    expect(rig.archives).toEqual(
      [true, false, true, false].map((writer) => ({
        params: { threadId },
        writer,
        closed: false
      }))
    )
  } finally {
    await rig.dispose()
  }
})

it('keeps a delete requested through the acquiring route when the writer is published', async () => {
  const rig = await conversation(true, undefined, false, { deletingAtAcquire: true })
  try {
    await rig.finish()
    expect(rig.archives).toEqual([])
  } finally {
    await rig.dispose()
  }
})

it('does not archive on delete even if preparation saw no live provider', async () => {
  const rig = await conversation(true)
  setStructuredAgentSessionHost(rig.host)
  const runtime = asRuntime({
    parts: {
      chatHost: { ensureStructuredAgentSessionHost: async () => {} },
      events: { mobileNotifications: { reconcileStructuredQuestionAttention: () => {} } },
      bots: { records: { list: () => [] } },
      orchestration: { getExistingOrchestrationDb: () => null },
      chats: {
        chatTabPeople: () => [],
        captureStructuredAgentSessionPresentation: () => null
      },
      tabClose: {
        closeChatTabs: async () => ({ hostList: true })
      }
    }
  })
  try {
    // Reproduce the lock gap: preparation did not mark the provider present at close.
    rig.host.deps.adapter.prepareChatDelete = async () => {}
    await rig.finish(0, async () => {
      expect(await deleteOrcaChat(runtime, sessionId)).toEqual({ outcome: 'deleted' })
    })
    expect(rig.archives).toEqual([])
  } finally {
    setStructuredAgentSessionHost(null)
    await rig.dispose()
  }
})

it.each([
  ['borrowed', false, 0],
  ['homeIfGone', false, 0],
  ['lane', false, 0],
  ['owner', false, 0],
  ['new', true, 1],
  ['look around', false, 1],
  ['homeIfGone', true, 0],
  ['lane', true, 0],
  ['owner', true, 0],
  ['teammate tab', true, 0],
  ['host tab', true, 0]
] as const)(
  'protects interactive bot chats on idle release (%s, started=%s)',
  async (kind, started, count) => {
    const run = {
      sessionKind: 'chat',
      chatSessionId: sessionId,
      ...(started ? { startedChatSessionId: sessionId } : {})
    }
    const botRuntime = asRuntime({
      parts: {
        chats: {
          chatTabPeople: () => (kind === 'teammate tab' ? ['owner', 'teammate'] : ['owner'])
        },
        bots: {
          lookAround: {
            botOfLook: () => (kind === 'look around' ? 'bot-2100' : null),
            botOfTidyUp: () => null
          },
          getExternalConversationSeam: () => ({
            linkForSession: () => (kind === 'owner' ? {} : null)
          })
        },
        host: {
          requireStore: () =>
            withCatalogReads({
              getBots: () => [makeBot(kind === 'homeIfGone' ? sessionId : undefined)],
              getBotLanes: () => ({ lanes: kind === 'lane' ? [{ currentChatId: sessionId }] : [] }),
              getAutomationRunsSnapshot: () => [run]
            })
        }
      }
    })
    const rig = await conversation(false, undefined, false, { botRuntime })
    try {
      await rig.finish(0, async () => {
        const visible = kind === 'host tab'
        await rig.host.tabs.setSessionTabVisibility(sessionId, visible, undefined, {
          background: !visible
        })
        expect(rig.store.isSessionInBackground(sessionId)).toBe(!visible)
      })
      expect(rig.archives).toHaveLength(count)
      if (kind === 'new') {
        const record = rig.store.getRecord(sessionId)!
        expect(
          isExclusiveAutomationChat(
            botRuntime,
            { ...record, sessionId: 'bot-group-member-room' },
            rig.store,
            true
          )
        ).toBe(false)
        expect(isExclusiveAutomationChat(botRuntime, record, rig.store, true)).toBe(true)
      }
    } finally {
      await rig.dispose()
    }
  }
)
