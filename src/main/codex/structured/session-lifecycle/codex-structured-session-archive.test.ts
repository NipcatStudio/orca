import { expect, it } from 'vitest'
import {
  chat,
  fakeCodex,
  launch,
  startThread
} from '../../app-server/shared-servers/codex-shared-server-pool-fixture'
import { toCodexAppServerResponseError } from '../../app-server/codex-app-server-request-error'
import { CodexStructuredSessionAdapter } from './codex-structured-session-adapter'
import { createQueuedMessageTestRig } from '../../../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'
import { eventually } from '../../../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig-provider.test-fixture'
import { HOST_TEST_SESSION as sessionId } from '../../../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'

const threadId = 'thread-1'

async function conversation(worker: boolean, failure?: string, shared = false) {
  const { connect, servers, pool } = fakeCodex()
  const archives: unknown[] = []
  let archived = false
  const adapter = new CodexStructuredSessionAdapter({
    resolveLaunch: async () => ({
      ...launch(),
      codexHome: null,
      resumeThreadId: servers.length ? threadId : null
    }),
    readProcessStartTime: async () => 1,
    openConnection: async (input, handlers) => {
      if (shared) {
        return pool.open(launch(), handlers ?? {}, { sessionId, skillRoots: [] })
      }
      const connection = await connect(input, handlers)
      const server = servers.at(-1)!
      const request = connection.request
      connection.request = async (method, params, options) => {
        if (method === 'thread/archive') {
          archives.push({ params, writer: server.hasWriter(threadId), closed: connection.closed })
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
  })
  const rig = await createQueuedMessageTestRig({
    probeOwner: async () => ({ outcome: 'pid-absent' }),
    hostDeps: { adapter, isAutomationSession: () => worker }
  })
  const finish = async (index = 0, beforeRelease?: () => Promise<void>) => {
    const sent = rig.send('work', undefined, {
      fence: rig.store.getConversation(sessionId)!.currentFence
    })
    expect(await sent.result).toMatchObject({ ok: true })
    await eventually(() =>
      expect(servers[index]?.requests.some(({ method }) => method === 'turn/start')).toBe(true)
    )
    const notify = servers[index]!.handlers.onNotification!
    const turnId = `turn-${index}`
    const item = { type: 'userMessage', id: `user-${index}`, clientId: sent.id, content: [] }
    notify('turn/started', { threadId, turn: { id: turnId, status: 'inProgress' } })
    notify('item/started', { threadId, turnId, item })
    notify('item/completed', { threadId, turnId, item })
    notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } })
    await eventually(() => expect(rig.store.getRecord(sessionId)?.lastTurn?.state).toBe('settled'))
    await beforeRelease?.()
    await rig.host.releaseIdleSession(sessionId, true)
    expect(rig.store.getRecord(sessionId)?.lease.claimStatus).toBe('released')
  }
  return { ...rig, finish, archives, servers, pool }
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
