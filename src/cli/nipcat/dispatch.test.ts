import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { HandlerContext } from '../dispatch/dispatch'
import { RuntimeClientError, type RuntimeCallOptions } from '../runtime/connection/types'
import { ORCHESTRATION_WORKER_LAUNCH_PREFERENCES_RUNTIME_CAPABILITY } from '../../shared/orchestration/orchestration-runtime-capabilities'
import { handlers } from './handlers'
import { ensure } from './ensure'
import { inspect } from './inspect'

const linked = { kind: 'dispatch', ref: 'w1', latest: null, state: 'working' }
const lane = { id: 'l1', slug: 'tools', botId: 'b1', state: 'active' }
const item = {
  number: 8,
  title: 'Check report',
  owner: { botId: 'b1', name: 'Desk' },
  lane,
  version: 3,
  status: 'working',
  links: [linked]
}
const startReceipt = { state: 'ready', taskId: 'task', dispatchId: 'w2', linkedItem: { number: 8 } }
const request = 'dispatch-retry-1'

function fixture(extra: Record<string, string> = {}, overrides: Record<string, unknown> = {}) {
  const writes: { method: string; params: unknown; requestId?: string }[] = []
  const replies: Record<string, unknown> = {
    'bots.items.show': { item },
    'bots.lanes': {
      lanes: [{ ...lane, defaults: { repoId: 'r', worktreeSelector: 'id:tree', agent: 'codex' } }]
    },
    'worktree.show': { worktree: { id: 'tree', repoId: 'r', branch: 'topic' } },
    'repo.show': { repo: { id: 'r', displayName: 'Project' } },
    'status.get': { capabilities: [ORCHESTRATION_WORKER_LAUNCH_PREFERENCES_RUNTIME_CAPABILITY] },
    'orchestration.requestShow': { requestId: request, state: 'absent' },
    'orchestration.send': { message: { id: 'mail' } },
    'orchestration.workerStart': startReceipt,
    ...overrides
  }
  const client = {
    isRemote: false,
    async call(method: string, params: Record<string, string>, options?: RuntimeCallOptions) {
      if (method === 'orchestration.workerStart' || method === 'orchestration.send') {
        writes.push({ method, params, requestId: options?.orchestrationRequestId })
      }
      if (
        method === 'bots.items.show' &&
        ((params.callerSessionId !== undefined && params.callerSessionId !== 'own-chat') ||
          params.item !== '8')
      ) {
        throw new RuntimeClientError('forbidden', 'Wrong chat')
      }
      if (method === 'orchestration.workerShow' && !(method in overrides)) {
        return {
          result: {
            dispatch: { id: params.dispatch, status: 'dispatched' },
            worker: {
              state: 'ready',
              worktreeId: 'tree',
              startOptions: {
                agent: 'codex',
                launch: { effective: { model: 'model', effort: 'high' } }
              }
            },
            projection: { liveness: { verdict: 'live' }, resource: { terminalState: 'active' } }
          }
        }
      }
      const value = replies[method]
      const result = typeof value === 'function' ? value() : value
      if (result instanceof Error) {
        throw result
      }
      if (!result) {
        throw new Error(method)
      }
      return { result }
    }
  }
  const ctx: HandlerContext = {
    client: client as unknown as HandlerContext['client'],
    cwd: process.cwd(),
    json: true,
    flags: new Map(Object.entries({ item: '8', 'request-id': request, body: 'Do this', ...extra }))
  }
  return { ctx, writes }
}

beforeEach(() => vi.stubEnv('ORCA_AGENT_SESSION_ID', 'own-chat'))
afterEach(() => vi.unstubAllEnvs())

it('joins lane placement and the latest dispatch once per lineage without echoing conversation text', async () => {
  const { ctx } = fixture(
    { lane: 'tools', bot: 'desk' },
    {
      'bots.items.show': {
        item: {
          ...item,
          waitingAsk: 'question',
          links: [{ ...linked, ref: 'old', latest: 'w1', report: { body: 'private' } }, linked]
        }
      }
    }
  )
  const result = await inspect(ctx)
  expect(result).toMatchObject({
    item: { version: 3, status: 'working', laneId: 'l1', unanswered: true },
    lane: { defaults: { repoId: 'r', worktreeSelector: 'id:tree' } },
    placement: { matches: true },
    hotWorkers: ['w1'],
    elapsedMs: expect.any(Number),
    rpcCount: expect.any(Number)
  })
  expect(JSON.stringify(result)).not.toContain('private')
})

it('sends the item-scoped continuation under the injected identity', async () => {
  const { ctx, writes } = fixture({ mode: 'continue' })
  expect(await ensure(ctx)).toMatchObject({
    outcome: 'continued',
    messageId: 'mail',
    dispatchId: 'w1'
  })
  expect(writes).toEqual([
    {
      method: 'orchestration.send',
      requestId: request,
      params: {
        from: undefined,
        to: 'dispatch:w1',
        type: 'dispatch',
        item: '8',
        subject: 'Check report',
        body: 'Do this',
        devMode: expect.any(Boolean)
      }
    }
  ])
})

it('uses a fresh follow-up dispatch ID from a finished hot worker', async () => {
  const { ctx } = fixture(
    {},
    {
      'bots.items.show': { item: { ...item, links: [{ ...linked, state: 'completed' }] } },
      'orchestration.workerShow': {
        dispatch: { id: 'w1', status: 'completed' },
        worker: { state: 'succeeded' },
        projection: { liveness: { verdict: 'live' }, resource: { terminalState: 'reclaimable' } }
      },
      'orchestration.send': { ...startReceipt, delivery: 'follow_up', followUpOf: 'w1' }
    }
  )
  expect(await ensure(ctx)).toMatchObject({
    outcome: 'continued',
    dispatchId: 'w2',
    followUpOf: 'w1'
  })
})

it('forces new with native origin, preferences and a durable request ID even with a live worker', async () => {
  const { ctx, writes } = fixture({
    mode: 'new',
    model: 'model',
    effort: 'high',
    'expected-version': '3'
  })
  expect(await ensure(ctx)).toMatchObject({
    outcome: 'dispatched',
    dispatchId: 'w2',
    linkedItem: 8
  })
  expect(writes).toEqual([
    {
      method: 'orchestration.workerStart',
      requestId: request,
      params: {
        from: undefined,
        origin: 'bot-item:8',
        spec: 'Do this',
        taskTitle: 'Check report',
        agent: 'codex',
        model: 'model',
        effort: 'high',
        worktree: 'id:tree',
        devMode: expect.any(Boolean)
      }
    }
  ])
})

it('replays the original start after the new link advanced the item version', async () => {
  const { ctx, writes } = fixture(
    { 'expected-version': '3' },
    {
      'bots.items.show': { item: { ...item, version: 4 } },
      'orchestration.workerStart': {
        ...startReceipt,
        mutation: { requestId: request, replayed: true }
      },
      'orchestration.requestShow': {
        requestId: request,
        method: 'orchestration.workerStart',
        state: 'completed',
        receipt: startReceipt
      }
    }
  )
  expect(await ensure(ctx)).toMatchObject({
    outcome: 'dispatched',
    dispatchId: 'w2',
    versionCheckMode: 'pre_dispatch_best_effort'
  })
  expect(writes[0]).toMatchObject({ method: 'orchestration.workerStart', requestId: request })
})

it.each([
  [{ ...item, status: 'done' }, {}, 'item_closed'],
  [{ ...item, status: 'canceled' }, {}, 'item_closed'],
  [{ ...item, status: 'closed' }, {}, 'item_closed'],
  [item, { 'expected-version': '2' }, 'version_conflict'],
  [item, { lane: 'elsewhere' }, 'invalid_argument'],
  [{ ...item, links: [], lane: null }, {}, 'missing_parameters'],
  [{ ...item, links: [] }, { mode: 'continue' }, 'no_hot_worker'],
  [{ ...item, links: [{ ...linked, state: 'unknown' }] }, {}, 'ambiguous_workers']
] as const)('blocks unsafe dispatch before writing (%s, %s)', async (record, flags, reason) => {
  const { ctx, writes } = fixture(flags, { 'bots.items.show': { item: record } })
  expect(await ensure(ctx)).toMatchObject({ outcome: 'blocked', reason })
  expect(writes).toEqual([])
})

it.each(['auto', 'continue'])('refuses to choose among live workers in %s', async (mode) => {
  const { ctx, writes } = fixture(
    { mode },
    { 'bots.items.show': { item: { ...item, links: [linked, { ...linked, ref: 'w2' }] } } }
  )
  expect(await ensure(ctx)).toMatchObject({
    outcome: 'blocked',
    candidates: [{ dispatchId: 'w1' }, { dispatchId: 'w2' }]
  })
  expect(writes).toEqual([])
})

it.each([
  ['pending', { accepted: { dispatchId: 'w2', taskId: 'task' } }, 'orchestration.workerStart'],
  ['completed', startReceipt, 'orchestration.workerStart'],
  ['completed', { ...startReceipt, linkedItem: { number: 9 } }, 'orchestration.workerStart'],
  ['completed', startReceipt, 'orchestration.send'],
  ['absent', undefined, undefined]
] as const)(
  'reconciles a lost reply against the native %s record',
  async (state, receipt, method) => {
    let initial = true
    const { ctx, writes } = fixture(
      {},
      {
        'bots.items.show': { item: { ...item, links: [] } },
        'orchestration.requestShow': () => {
          if (initial) {
            initial = false
            return { requestId: request, state: 'absent' }
          }
          return { requestId: request, state, receipt, method }
        },
        'orchestration.workerStart': new RuntimeClientError('runtime_timeout', 'lost', {
          orchestrationRequestId: request
        })
      }
    )
    expect(await ensure(ctx)).toMatchObject({
      requestId: request,
      outcome: 'outcome_unknown',
      conflictingReceipt: { state, method, ...(receipt ? { dispatchId: 'w2' } : {}) }
    })
    expect(writes.map((w) => w.requestId)).toEqual([request])
  }
)

it.each([
  ['starting', 'accepted_not_ready'],
  ['outcome_unknown', 'outcome_unknown'],
  ['failed', 'failed']
])('preserves dispatch evidence for %s', async (state, outcome) => {
  const { ctx } = fixture(
    { mode: 'new' },
    { 'orchestration.workerStart': { ...startReceipt, state } }
  )
  expect(await ensure(ctx)).toMatchObject({ outcome, dispatchId: 'w2' })
})

it('keeps an explicit new worktree request out of the live worker mailbox', async () => {
  const { ctx, writes } = fixture({ mode: 'new', worktree: 'new-top-level' })
  expect(await ensure(ctx)).toMatchObject({ outcome: 'dispatched' })
  expect(writes).toMatchObject([
    { method: 'orchestration.workerStart', params: { worktree: 'new-top-level', repo: 'id:r' } }
  ])
})

it('never falls back to a fresh launch on lost worker evidence', async () => {
  const { ctx, writes } = fixture(
    {},
    { 'orchestration.workerShow': new RuntimeClientError('runtime_timeout', 'lost') }
  )
  expect(await ensure(ctx)).toMatchObject({
    outcome: 'blocked',
    reason: 'ambiguous_workers',
    candidates: [{ dispatchId: 'w1', error: 'runtime_timeout' }]
  })
  expect(writes).toEqual([])
})

it('does not invent an identity when the caller lacks session and terminal credentials', async () => {
  vi.stubEnv('ORCA_AGENT_SESSION_ID', undefined)
  vi.stubEnv('ORCA_TERMINAL_HANDLE', undefined)
  const { ctx, writes } = fixture()
  expect(await ensure(ctx)).toMatchObject({
    outcome: 'blocked',
    reason: 'no_active_sender_terminal'
  })
  expect(writes).toEqual([])
})

it('preserves the accepted dispatch from a pending operation after a host restart', async () => {
  const { ctx } = fixture(
    { mode: 'new' },
    {
      'orchestration.workerStart': new RuntimeClientError('operation_unknown', 'pending', {
        dispatchId: 'w3'
      })
    }
  )
  expect(await ensure(ctx)).toMatchObject({ outcome: 'accepted_not_ready', dispatchId: 'w3' })
})

const ambiguous = { ...item, version: 4, links: [linked, { ...linked, ref: 'w2' }] }
const pending = {
  requestId: request,
  method: 'orchestration.send',
  state: 'pending',
  receipt: { accepted: { taskId: 'task', dispatchId: 'w2' } }
}
const accepted = new RuntimeClientError('operation_unknown', 'accepted', {
  requestId: request,
  dispatchId: 'w2'
})
const original = { dispatch: { id: 'w2', taskId: 'task', followUpOf: 'w1' } }

it('recovers an accepted follow-up by original target before checking version or live workers', async () => {
  const { ctx, writes } = fixture(
    { 'expected-version': '3' },
    {
      'bots.items.show': { item: ambiguous },
      'orchestration.requestShow': pending,
      'orchestration.workerShow': original,
      'orchestration.send': accepted
    }
  )
  expect(await ensure(ctx)).toMatchObject({
    outcome: 'accepted_not_ready',
    taskId: 'task',
    dispatchId: 'w2'
  })
  expect(writes).toMatchObject([
    { method: 'orchestration.send', requestId: request, params: { to: 'dispatch:w1' } }
  ])
})

it.each([
  [original, new RuntimeClientError('request_mismatch', 'different payload')],
  [
    original,
    new RuntimeClientError('operation_unknown', 'different dispatch', {
      requestId: request,
      dispatchId: 'x'
    })
  ],
  [{ dispatch: { ...original.dispatch, taskId: 'other' } }, accepted],
  [
    original,
    {
      ...startReceipt,
      followUpOf: 'w1',
      delivery: 'follow_up',
      mutation: { requestId: request, replayed: false }
    }
  ]
])('never trusts an unverified pending send (%s, %s)', async (worker, response) => {
  const { ctx } = fixture(
    { body: 'changed' },
    {
      'orchestration.requestShow': pending,
      'orchestration.workerShow': worker,
      'orchestration.send': response
    }
  )
  expect(await ensure(ctx)).toMatchObject({
    outcome: 'outcome_unknown',
    conflictingReceipt: { taskId: 'task', dispatchId: 'w2' }
  })
})

it.each([
  { ...startReceipt, linkedItem: { number: 9 } },
  { ...startReceipt, linkedItem: undefined }
])(
  'refuses a completed start without the requested item before any replay (%s)',
  async (receipt) => {
    const { ctx, writes } = fixture(
      {},
      {
        'orchestration.requestShow': {
          requestId: request,
          state: 'completed',
          method: 'orchestration.workerStart',
          receipt
        }
      }
    )
    expect(await ensure(ctx)).toMatchObject({
      outcome: 'outcome_unknown',
      conflictingReceipt: { dispatchId: 'w2' }
    })
    expect(writes).toEqual([])
  }
)

it('exits nonzero for an unverified replay without exposing its body', async () => {
  const { ctx } = fixture(
    {},
    {
      'orchestration.requestShow': {
        requestId: request,
        state: 'completed',
        method: 'orchestration.workerStart',
        receipt: { ...startReceipt, spec: 'private' }
      }
    }
  )
  const previous = process.exitCode
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  try {
    await handlers['nipcat dispatch ensure'](ctx)
    expect(process.exitCode).toBe(1)
    const raw = String(output.mock.calls[0][0])
    expect(JSON.parse(raw)).toMatchObject({
      outcome: 'outcome_unknown',
      conflictingReceipt: { linkedItem: 8 }
    })
    expect(raw).not.toContain('private')
  } finally {
    output.mockRestore()
    process.exitCode = previous
  }
})

it.each(['auto', 'continue'])('checks all explicit worker constraints for %s', async (mode) => {
  const cases: readonly Record<string, string>[] = [
    { agent: 'different' },
    { model: 'different' },
    { effort: 'low' },
    { worktree: 'new-top-level' },
    { worktree: 'id:other' },
    { repo: 'id:other' }
  ]
  for (const args of cases) {
    const { ctx, writes } = fixture(
      { mode, ...args },
      {
        'worktree.show': { worktree: { id: args.worktree ? 'other' : 'tree', repoId: 'r' } },
        'repo.show': { repo: { id: 'other' } }
      }
    )
    expect(await ensure(ctx)).toMatchObject({
      outcome: 'blocked',
      reason: 'worker_constraint_mismatch'
    })
    expect(writes).toEqual([])
  }
  const { ctx } = fixture({
    mode,
    worktree: 'id:tree',
    repo: 'id:r',
    agent: 'codex',
    model: 'model',
    effort: 'high'
  })
  expect(await ensure(ctx)).toMatchObject({ outcome: 'continued' })
})

it('blocks ambiguous auto even for new worktrees', async () => {
  const { ctx, writes } = fixture(
    { worktree: 'new-top-level' },
    { 'bots.items.show': { item: ambiguous } }
  )
  expect(await ensure(ctx)).toMatchObject({ outcome: 'blocked', reason: 'ambiguous_workers' })
  expect(writes).toEqual([])
})

it.each(['follow_up', 'reopened', 'started_fresh'])(
  'reports the real delivery and new dispatch for %s',
  async (delivery) => {
    const { ctx } = fixture(
      {},
      { 'orchestration.send': { ...startReceipt, followUpOf: 'w1', delivery } }
    )
    expect(await ensure(ctx)).toMatchObject({
      outcome: delivery === 'started_fresh' ? 'started_fresh' : 'continued',
      delivery,
      dispatchId: 'w2'
    })
  }
)

it('sends the scrub-safe pane key only for terminal callers', async () => {
  vi.stubEnv('ORCA_AGENT_PANE', 'stable-pane')
  vi.stubEnv('ORCA_TERMINAL_HANDLE', 'terminal')
  const chat = fixture()
  await ensure(chat.ctx)
  expect(chat.writes[0]).toMatchObject({ params: { senderPaneKey: undefined } })
  vi.stubEnv('ORCA_AGENT_SESSION_ID', undefined)
  const terminal = fixture()
  await ensure(terminal.ctx)
  expect(terminal.writes[0]).toMatchObject({
    params: { from: 'terminal', senderPaneKey: 'stable-pane' }
  })
})
