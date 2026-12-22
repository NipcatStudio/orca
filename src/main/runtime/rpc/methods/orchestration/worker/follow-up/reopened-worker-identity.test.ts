import { expect, it, vi } from 'vitest'
import {
  fakeCodex,
  launch
} from '../../../../../../codex/app-server/shared-servers/codex-shared-server-pool-fixture'
import { toCodexAppServerResponseError } from '../../../../../../codex/app-server/codex-app-server-request-error'
import { CodexStructuredSessionAdapter } from '../../../../../../codex/structured/session-lifecycle/codex-structured-session-adapter'
import { setStructuredAgentSessionHost } from '../../../../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { createQueuedMessageTestRig } from '../../../../../../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'
import { eventually } from '../../../../../../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig-provider.test-fixture'
import { HOST_TEST_LOCATION } from '../../../../../../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import { StructuredAgentSessionAdapterRouter } from '../../../../../../native-chat/agent-session-wire/providers/structured-agent-session-adapter-router'
import { claudeAndCodexAgents } from '../../../../../../native-chat/agent-session-wire/providers/testing/structured-agent-session-adapter-router.test-fixture'
import { WorkerAutoReleaseActivity } from '../../../../../orchestration/terminal-authority/release/worker-auto-release-activity'
import {
  mintStructuredWorkerHandle,
  mintStructuredWorkerPaneKey,
  structuredWorkerIdentities,
  structuredWorkerProcessIncarnation
} from '../../../../../orchestration/terminal-authority/structured-sessions/structured-worker-identity'
import { RpcDispatcher } from '../../../../dispatcher'
import {
  ADDRESS_Y,
  SESSION_Y as sessionId,
  orchestrationRequest,
  resultOf
} from '../../../../orchestration/callers/session.test-fixture'
import { ORCHESTRATION_METHODS } from '../../orchestration'
import { releaseStructuredWorkerSession } from '../../structured-workers/orchestration-structured-worker-session'
import {
  coordinatorPaneKey,
  createWorkerReleaseFixture,
  isStartReceipt
} from '../release/worker-release.test-fixture'

const worktreeId = 'repo::worktree'
const threadId = 'thread-1'

async function codexWorker() {
  const { connect, servers } = fakeCodex()
  let archived = false
  const adapter = new CodexStructuredSessionAdapter({
    resolveLaunch: async () => ({
      ...launch(),
      codexHome: null,
      resumeThreadId: servers.length ? threadId : null
    }),
    readProcessStartTime: async () => 1,
    openConnection: async (input, handlers) => {
      const connection = await connect(input, handlers)
      const request = connection.request
      connection.request = async (method, params, options) => {
        if (method === 'thread/resume' && archived) {
          throw toCodexAppServerResponseError(method, {
            code: -32600,
            message: `session ${threadId} is archived`
          })
        }
        if (method === 'thread/archive' || method === 'thread/unarchive') {
          archived = method === 'thread/archive'
        }
        return request(method, params, options)
      }
      return connection
    }
  })
  const rig = await createQueuedMessageTestRig({
    sessionId,
    location: { ...HOST_TEST_LOCATION, workspaceId: worktreeId },
    probeOwner: async () => ({ outcome: 'pid-absent' }),
    hostDeps: {
      adapter: new StructuredAgentSessionAdapterRouter(
        claudeAndCodexAgents({ codex: adapter, claude: adapter }),
        () => adapter.closeAll()
      ),
      isAutomationSession: () => true
    }
  })
  return { ...rig, servers }
}

it('admits the reopened worker after idle release and archives it again after reporting', async () => {
  const { host, store, servers, send, settleAccepted, dispose } = await codexWorker()
  const { db, runtime, activeRunId, call } = createWorkerReleaseFixture()
  vi.mocked(runtime.parts.records.getTerminalProcessIncarnation).mockRestore()
  vi.mocked(runtime.parts.orchestration.getOrchestrationDispatchAuthority).mockRestore()
  vi.mocked(runtime.parts.records.getTerminalPaneKey).mockRestore()
  const pane = runtime.parts.records.getTerminalPaneKey.bind(runtime.parts.records)
  vi.spyOn(runtime.parts.records, 'getTerminalPaneKey').mockImplementation((handle) =>
    handle === 'term_coord' ? coordinatorPaneKey : pane(handle)
  )
  vi.spyOn(runtime.parts.chatHost, 'ensureStructuredAgentSessionHost').mockResolvedValue()
  vi.spyOn(runtime.parts.chatHost, 'getStructuredAgentSessionCreateSupport').mockResolvedValue({
    supported: true
  })
  vi.spyOn(runtime.parts.chats, 'publishStructuredAgentSessionTab').mockResolvedValue(undefined)
  setStructuredAgentSessionHost(host)
  const rpc = new RpcDispatcher({ runtime, methods: ORCHESTRATION_METHODS })
  const report = async (method: string, params: Record<string, unknown>) =>
    resultOf(
      await rpc.dispatch(
        orchestrationRequest(method, { from: ADDRESS_Y, ...params }, { sessionId })
      )
    )
  const handle = mintStructuredWorkerHandle()
  const activity = new WorkerAutoReleaseActivity(() => db)
  async function takeTurn(index: number) {
    await eventually(() =>
      expect(servers[index]?.requests.some((r) => r.method === 'turn/start')).toBe(true)
    )
    const server = servers[index]!
    const clientId = server.requests.find((r) => r.method === 'turn/start')!.params
      ?.clientUserMessageId
    const notify = server.handlers.onNotification!
    const turnId = `turn-${index}`
    notify('turn/started', { threadId, turn: { id: turnId, status: 'inProgress' } })
    if (typeof clientId !== 'string') {
      throw new Error('No Codex turn to accept')
    }
    await settleAccepted(clientId, String(index))
    activity.observeChat({ sessionId, agent: 'codex', status: 'working' })
    return async (dispatchId: string) => {
      const taskId = db.dispatches.getDispatchContextById(dispatchId)!.task_id
      await report('orchestration.send', {
        type: 'worker_done',
        subject: 'Finished',
        payload: JSON.stringify({ dispatchId, taskId, outcome: 'succeeded' })
      })
      expect(db.tasks.getTask(taskId)?.status).toBe('completed')
      notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } })
      await eventually(() => expect(store.getRecord(sessionId)?.lastTurn?.state).toBe('settled'))
      await host.flushStreamedEvents(sessionId)
      activity.observeChat({ sessionId, agent: 'codex', status: 'idle' })
      await eventually(() => expect(store.getRecord(sessionId)?.lease.claimStatus).toBe('released'))
      expect(server.requests).toContainEqual({ method: 'thread/archive', params: { threadId } })
    }
  }
  try {
    const { dispatch } = db.workerStarts.createStartingWorkerDispatch({
      taskSpec: 'First round',
      taskRunId: activeRunId,
      creator: { kind: 'terminal', handle: 'term_coord', paneKey: coordinatorPaneKey },
      maxDepth: 3,
      startOptions: { agent: 'codex' },
      runtimeEpoch: runtime.parts.host.getRuntimeId()
    })
    db.workerAuthority.prepareStartingWorkerAuthority({
      dispatchId: dispatch.id,
      handle,
      paneKey: mintStructuredWorkerPaneKey(sessionId),
      processIncarnation: structuredWorkerProcessIncarnation(sessionId),
      hostScope: JSON.stringify({ kind: 'local', hostId: 'local' }),
      worktreeId,
      setupState: 'not_applicable',
      effects: [],
      terminalOwnership: 'created'
    })
    db.workerDispatches.markWorkerDispatchReady(dispatch.id)
    expect(await send('First round', undefined, { internal: true }).result).toMatchObject({
      ok: true
    })
    const finishFirst = await takeTurn(0)
    const firstFence = store.getRecord(sessionId)!.lease.runtimeFence
    await finishFirst(dispatch.id)
    const release = db.terminalReleases.requestWorkerTerminalRelease(dispatch.id)
    if (release.disposition !== 'requested') {
      throw new Error(release.disposition)
    }
    db.terminalArchives.settleWorkerTerminalRelease(release.resource.id)
    const pending = call('orchestration.send', {
      from: 'term_coord',
      to: `dispatch:${dispatch.id}`,
      subject: 'Follow-up',
      body: 'Second round'
    })
    const [finishSecond, next] = await Promise.all([takeTurn(1), pending])
    expect(next).toMatchObject({ state: 'ready', delivery: 'reopened', followUpOf: dispatch.id })
    if (!isStartReceipt(next)) {
      throw new Error('Expected a new Dispatch')
    }
    expect(store.getRecord(sessionId)!.lease.runtimeFence).toBeGreaterThan(firstFence)
    expect(
      servers[1]!.requests
        .filter(({ method }) => method === 'thread/unarchive' || method === 'thread/resume')
        .map(({ method, params }) => [method, params?.threadId])
    ).toEqual([
      ['thread/unarchive', threadId],
      ['thread/resume', threadId]
    ])
    // SQLite timestamps have second precision. Force a same-second release and reopen.
    db.db.exec("UPDATE worker_terminal_resources SET updated_at = datetime('now')")
    expect(await report('orchestration.ask', { question: 'Proceed?', wait: false })).toMatchObject({
      pending: true
    })
    expect(
      await report('orchestration.send', {
        type: 'escalation',
        subject: 'Check the follow-up',
        payload: JSON.stringify({
          dispatchId: next.dispatchId,
          taskId: db.dispatches.getDispatchContextById(next.dispatchId)!.task_id
        })
      })
    ).toMatchObject({ message: { type: 'escalation' } })
    const incarnation = structuredWorkerProcessIncarnation(sessionId)
    expect(
      db.workerTerminals.getWorkerTerminalResourceByProcessIncarnation(incarnation)
        ?.owner_dispatch_id
    ).toBe(next.dispatchId)
    expect(
      db.sessionParties.readSessionPartyRows([sessionId])[0]?.resource?.owner_dispatch_id
    ).toBe(next.dispatchId)
    await finishSecond(next.dispatchId)
  } finally {
    releaseStructuredWorkerSession(sessionId, runtime.parts.mail)
    structuredWorkerIdentities.forget(handle)
    setStructuredAgentSessionHost(null)
    vi.restoreAllMocks()
    await dispose()
    db.close()
  }
})
