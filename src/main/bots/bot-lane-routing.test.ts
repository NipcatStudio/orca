import { BOT_ITEMS_OWNER_METHODS } from '../runtime/rpc/methods/bots/items/owner-methods'
import { commitBotLaneReplacement } from './bot-lane-replacement'
import { eventViewOf } from './items/bot-items-rows'
import { RpcDispatcher } from '../runtime/rpc/dispatcher'
import { BOT_LANE_METHODS } from '../runtime/rpc/methods/bot-lanes'
import { CLI_AGENT_CALLER_CLIENT_CAPABILITY } from '#shared/remote-runtime/cli-agent-caller-capability'
import { botItemEventsForClient } from '../runtime/rpc/methods/bots/items/waiting-compat'
import { BotItemShowReadSchema } from '#shared/bots/items/bot-item-schema'
import { makeTestBotItem } from '#shared/bots/items/bot-item.test-fixture'
import { readInboxReply } from '../runtime/orchestration/db/messages/inbox-reply-read'
import { sendOwedBotItemMailOnce } from './items/bot-item-owed-mail'
import { expect, it, vi } from 'vitest'
import { BOT_ITEM_OWNER_MOVE_LANE_METHOD as move } from '../runtime/rpc/methods/bots-items-owner-move-lane'
import { botItemMailId, sendBotItemMail } from '../runtime/rpc/methods/bots/items/items-mail'
import { LOCAL_CLI_RPC_CALLER } from '../runtime/rpc/callers/rpc-caller-identity'
import type { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import { laneFixture } from './bot-lane.test-fixture'
import { botLaneView, laneOfChat } from './bot-lanes'
import { laneMailTarget, namedLaneMailTarget, laneMailStillCurrent } from './bot-lane-mail'
import {
  FIRST,
  HOME,
  OLD,
  NEW,
  CLEAR,
  routingFixture,
  tools,
  home,
  request
} from './bot-lane-routing.test-fixture'

it('routes historical lane mail to its current lineage and archived mail to Home with provenance', async () => {
  const fixture = routingFixture()
  const { runtime, bot, put } = fixture
  expect(laneOfChat(runtime, CLEAR)?.id).toBe('lane-1')
  expect(botLaneView(runtime, bot, fixture.state.lanes[0]!).currentSessionId).toBe(CLEAR)
  const target = await laneMailTarget(runtime, bot, 'lane-1', null)
  expect(target.sessionId).toBe(CLEAR)
  expect(laneMailStillCurrent(runtime, bot, target)).toBe(true)
  await expect(laneMailTarget(runtime, bot, 'lane-1', ['other'])).rejects.toThrow(
    'lane_access_denied'
  )
  put({ ...fixture.state.lanes[0]!, version: 3, state: 'archived' })
  expect(laneMailStillCurrent(runtime, bot, target)).toBe(false)
  await expect(namedLaneMailTarget(runtime, bot, 'owner', 'tools', false)).rejects.toThrow(
    'lane_archived'
  )
  const archived = await laneMailTarget(runtime, bot, 'lane-1', null)
  expect(archived.sessionId).toBe(HOME)
  expect(archived.archivedNote).toContain('Tools / tools is archived')
  await expect(namedLaneMailTarget(runtime, bot, 'owner', 'unknown', false)).rejects.toThrow(
    'lane_not_found'
  )
  put(laneFixture({ id: 'empty', slug: 'empty', currentChatId: null }))
  await expect(namedLaneMailTarget(runtime, bot, 'owner', 'empty', false)).rejects.toThrow(
    'lane_session_unavailable'
  )
  expect(fixture.state.memberships.filter((entry) => entry.laneId === 'empty')).toEqual([])
})

it('commits just one racing owner move, keeps the source and history, and undoes to a chat or a lane silently', async () => {
  const { items, db, context, add } = routingFixture()
  const item = add()
  const moves = await Promise.allSettled([
    move.handler(request(item), context),
    move.handler({ ...request(item), ...home }, context)
  ])
  expect(moves.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
  expect(moves.find((result) => result.status === 'rejected')?.reason).toMatchObject({
    code: 'item_changed'
  })
  const winner = items.get(item)?.laneId === tools.laneId ? tools : home
  expect(items.get(item)).toMatchObject({
    uid: item,
    number: 1,
    chatId: OLD,
    status: 'planned',
    version: 2,
    ownerBotId: 'bot-1',
    laneId: winner.laneId
  })
  expect(items.eventsBefore(item, 0, 10)).toMatchObject([
    { kind: 'made' },
    { kind: 'reassigned_lane', actor: { kind: 'owner' }, data: { from: null, to: winner.laneId } }
  ])
  await move.handler({ ...winner, item, action: 'undoToChat', expectedVersion: 2 }, context)
  expect(items.get(item)?.laneId ?? null).toBeNull()
  await move.handler({ ...request(item), expectedVersion: 3 }, context)
  await move.handler(
    { ...home, action: 'move', item, expectedVersion: 4, fromLaneId: 'lane-1' },
    context
  )
  await expect(
    move.handler({ ...home, action: 'undoToChat', item, expectedVersion: 5 }, context)
  ).rejects.toThrow('lane_version_conflict')
  await move.handler(
    { ...tools, action: 'move', item, expectedVersion: 5, fromLaneId: 'home' },
    context
  )
  expect(items.get(item)).toMatchObject({ laneId: 'lane-1', version: 6, chatId: OLD })
  expect(items.owedMail(0).mails).toEqual([])
  expect(readInboxReply(db, { limit: 10 }).messages).toEqual([])
})

it('refuses agent, foreign, changed, archived and busy moves without committing', async () => {
  const { items, context, add, db, put } = routingFixture()
  const item = add()
  const req = request(item)
  await expect(move.handler(req, { ...context, caller: LOCAL_CLI_RPC_CALLER })).rejects.toThrow(
    'Only your owner'
  )
  await expect(move.handler({ ...req, botId: 'other' }, context)).rejects.toThrow(
    'lane_access_denied'
  )
  await expect(move.handler(request(add('planned', ['teammate'])), context)).rejects.toThrow(
    'lane_access_denied'
  )
  put(laneFixture({ id: 'foreign', homeOf: { accountId: 'other' }, currentChatId: null }))
  await expect(
    move.handler({ ...req, laneId: 'foreign', laneVersion: 1 }, context)
  ).rejects.toThrow('lane_access_denied')
  await expect(move.handler(request(add('working')), context)).rejects.toThrow('active work')
  const task = db.tasks.createTask({ runId: 'run_legacy_local', spec: 'Test' })
  const { dispatch } = db.workerStarts.createStartingWorkerDispatch({
    creator: { kind: 'system' },
    maxDepth: 10,
    taskId: task.id,
    startOptions: { agent: 'codex' }
  })
  await expect(move.handler(request(add('planned', null, dispatch.id)), context)).rejects.toThrow(
    'active work'
  )
  const queued = move.handler(req, context)
  put(laneFixture({ currentChatId: NEW, version: 3 }))
  await expect(queued).rejects.toThrow('lane_version_conflict')
  put(laneFixture({ currentChatId: NEW, version: 4, state: 'archived' }))
  await expect(move.handler({ ...req, laneVersion: 4 }, context)).rejects.toThrow('lane_archived')
  expect(items.get(item)).toMatchObject({ version: 1, chatId: OLD })
})

it('allows a shared account only its own single-person items and lanes', async () => {
  const { bot, items, context, add, put } = routingFixture()
  const accountId = 'alice'
  bot.shares = [
    {
      kind: 'account',
      shareId: 'share',
      accountId,
      email: 'alice@example.com',
      addedAt: 1,
      acceptedAt: 2
    }
  ]
  const callerScope = { kind: 'bot-share', botId: bot.id, accountId } as const
  const alice = { ...context, callerScope }
  put(laneFixture({ id: 'alice-tools', homeOf: { accountId }, currentChatId: null }))
  const item = add('planned', [accountId])
  const req = { ...request(item), laneId: 'alice-tools', laneVersion: 1 }
  await expect(move.handler(req, context)).rejects.toThrow('lane_access_denied')
  await expect(move.handler(request(add()), alice)).rejects.toThrow('lane_access_denied')
  await expect(
    move.handler({ ...req, item: add('planned', [accountId, 'bob']) }, alice)
  ).rejects.toThrow('lane_access_denied')
  await move.handler(req, alice)
  expect(items.eventsBefore(item, 0, 1)).toMatchObject([
    { actor: { kind: 'owner', person: { accountId } }, data: { to: 'alice-tools' } }
  ])
})

it('sends only one explicit handoff for the committed cursor, then routes the next reply to the current session', async () => {
  const { items, db, context, add, runtime } = routingFixture()
  const item = add()
  expect(await move.handler(request(item), context)).toEqual({ itemVersion: 2, lastEventId: 'e2' })
  const handoff = {
    ...tools,
    item,
    action: 'handoff',
    expectedVersion: 2,
    lastEventId: 'e2'
  } as const
  await expect(move.handler({ ...handoff, lastEventId: 'e1' }, context)).rejects.toThrow(
    'lane_version_conflict'
  )
  await Promise.all([move.handler(handoff, context), move.handler(handoff, context)])
  expect(readInboxReply(db, { limit: 10 }).messages).toHaveLength(1)
  expect(db.inbox.getMessageById(botItemMailId(2))).toMatchObject({
    to_handle: `orca_session_id:${CLEAR}`,
    body: expect.stringContaining('itemVersion=2, lastEventId=e2')
  })
  items.ownerComment(item, 'Continue', { kind: 'owner' })
  await expect(move.handler(handoff, context)).rejects.toMatchObject({ code: 'item_changed' })
  const [owed] = items.owedMail(0).mails
  expect(await sendBotItemMail(runtime, owed!)).toBe(true)
  expect(db.inbox.getMessageById(botItemMailId(owed!.id))?.to_handle).toBe(
    `orca_session_id:${CLEAR}`
  )
})

it('preserves a committed move if the handoff session is unavailable, without falling back to Home', async () => {
  const { items, db, context, add, put } = routingFixture()
  const item = add()
  put(laneFixture({ id: 'empty', slug: 'empty', currentChatId: null }))
  const target = { botId: 'bot-1', laneId: 'empty', laneVersion: 1, item }
  await move.handler({ ...request(item), ...target }, context)
  await expect(
    move.handler({ ...target, action: 'handoff', expectedVersion: 2, lastEventId: 'e2' }, context)
  ).rejects.toThrow('lane_session_unavailable')
  expect(items.get(item)).toMatchObject({ version: 2, laneId: 'empty' })
  expect(readInboxReply(db, { limit: 10 }).messages).toEqual([])
})

function start(db: OrchestrationDb, options: { originRef?: string; followUpOf?: string } = {}) {
  const task = db.tasks.createTask({ runId: 'run_legacy_local', spec: 'Work' })
  return db.workerStarts.createStartingWorkerDispatch({
    creator: { kind: 'system' },
    maxDepth: 10,
    taskId: task.id,
    startOptions: { agent: 'codex' },
    ...options
  }).dispatch.id
}

function barrier() {
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  return {
    ready: entered.promise,
    release: resume.resolve,
    pause: () => {
      entered.resolve()
      return resume.promise
    }
  }
}

const continueMove = (item: string) =>
  ({ ...tools, item, action: 'handoff', expectedVersion: 2, lastEventId: 'e2' }) as const

function changeActivity(
  db: OrchestrationDb,
  change: string,
  first: string,
  wait: { enabled: boolean },
  item: string
) {
  if (change === 'followup') {
    start(db, { followUpOf: first })
  } else if (change === 'automation') {
    wait.enabled = true
  } else {
    start(db, { originRef: `bot-item:${change === 'pending' ? item : 'another'}` })
  }
}

it('rejects a follow-up starting during the idle read before an initial move', async () => {
  const { db, items, runtime, context, add } = routingFixture()
  const first = start(db)
  db.dispatchCompletion.failDispatch(first, 'Stopped', { workerProcessExited: true })
  const item = add('planned', null, first)
  const gate = barrier()
  const join = runtime.parts.bots.botItems.join
  const read = join.readLinkedWorkers.bind(join)
  vi.spyOn(join, 'readLinkedWorkers').mockImplementationOnce(async (...args) => {
    const snapshot = await read(...args)
    await gate.pause()
    return snapshot
  })
  const moving = move.handler(request(item), context)
  await gate.ready
  start(db, { followUpOf: first })
  gate.release()
  await expect(moving).rejects.toThrow('active work')
  expect(items.get(item)?.version).toBe(1)
})

it.each(['followup', 'pending', 'automation', 'unrelated'])(
  'checks activity at undo admission: %s',
  async (change) => {
    const { db, items, context, remote, add, wait } = routingFixture()
    const first = start(db)
    db.dispatchCompletion.failDispatch(first, 'Stopped', { workerProcessExited: true })
    const item = add('planned', null, change === 'automation' ? wait.id : first)
    await move.handler(request(item), context)
    const gate = barrier()
    vi.spyOn(remote, 'eventsBefore').mockImplementationOnce(async (...args) => {
      await gate.pause()
      return items.eventsBefore(...args)
    })
    const undo = move.handler({ ...tools, item, action: 'undoToChat', expectedVersion: 2 }, context)
    await gate.ready
    changeActivity(db, change, first, wait, item)
    gate.release()
    if (change === 'unrelated') {
      await undo
      expect(items.get(item)?.laneId ?? null).toBeNull()
    } else {
      await expect(undo).rejects.toThrow('active work')
      expect(items.get(item)).toMatchObject({ version: 2, laneId: 'lane-1' })
    }
    expect(readInboxReply(db, { limit: 10 }).messages).toEqual([])
  }
)

it('refuses a new dispatch before the asynchronous item link exists', async () => {
  const { db, items, context, add } = routingFixture()
  const item = add()
  const id = start(db, { originRef: `bot-item:${item}` })
  await expect(move.handler(request(item), context)).rejects.toThrow('active work')
  expect(items.get(item)?.version).toBe(1)
  db.dispatchCompletion.failDispatch(id, 'Stopped', { workerProcessExited: true })
  await move.handler(request(item), context)
})

it.each(['followup', 'pending', 'automation', 'unrelated'])(
  'checks activity immediately before handoff insert: %s',
  async (change) => {
    const { db, runtime, context, add, wait } = routingFixture()
    const first = start(db)
    db.dispatchCompletion.failDispatch(first, 'Stopped', { workerProcessExited: true })
    const item = add('planned', null, change === 'automation' ? wait.id : first)
    await move.handler(request(item), context)
    const gate = barrier()
    const host = await runtime.parts.chatHost.ensureStructuredAgentSessionHost()
    vi.spyOn(runtime.parts.chatHost, 'ensureStructuredAgentSessionHost').mockImplementationOnce(
      async () => {
        await gate.pause()
        return host
      }
    )
    const handoff = move.handler(continueMove(item), context)
    await gate.ready
    changeActivity(db, change, first, wait, item)
    gate.release()
    await (change === 'unrelated' ? handoff : expect(handoff).rejects.toThrow('active work'))
    expect(readInboxReply(db, { limit: 10 }).messages).toHaveLength(change === 'unrelated' ? 1 : 0)
  }
)

it('can reconfirm a first session and retry an uncertain delivery without replay', async () => {
  const { db, runtime, items, context, add, put } = routingFixture()
  const item = add()
  put(laneFixture({ id: 'empty', slug: 'empty', currentChatId: null, version: 2 }))
  await move.handler({ ...request(item), laneId: 'empty' }, context)
  put(laneFixture({ id: 'empty', slug: 'empty', currentChatId: FIRST, version: 3 }))
  expect(readInboxReply(db, { limit: 10 }).messages).toEqual([])
  await expect(move.handler({ ...continueMove(item), laneId: 'empty' }, context)).rejects.toThrow(
    'lane_version_conflict'
  )
  const fresh = { ...continueMove(item), laneId: 'empty', laneVersion: 3 }
  vi.spyOn(runtime.parts.chatHost, 'ensureStructuredAgentSessionHost').mockRejectedValueOnce(
    new Error('transient')
  )
  await expect(move.handler(fresh, context)).rejects.toThrow('transient')
  expect(readInboxReply(db, { limit: 10 }).messages).toEqual([])
  vi.spyOn(runtime.parts.mail, 'notifyMessageArrived').mockImplementationOnce(() => {
    throw new Error('lost response')
  })
  await expect(move.handler(fresh, context)).rejects.toThrow('lost response')
  const show = BOT_ITEMS_OWNER_METHODS.find((entry) => entry.name === 'bots.items.owner.show')!
  const read = (page: object) =>
    show.handler(show.params.parse({ botId: tools.botId, item, ...page }), context)
  expect(await read({ after: 'e2' })).toMatchObject({
    events: [],
    laneHandoffEventId: 'e2',
    item: { version: 2, lastEventId: 'e2' }
  })
  expect(await read({ newest: true })).toMatchObject({
    events: [{ id: 'e1' }, { id: 'e2' }],
    laneHandoffEventId: 'e2'
  })
  await move.handler(fresh, context)
  expect(items.get(item)?.lastEventId).toBe(2)
  expect(readInboxReply(db, { limit: 10 }).messages).toHaveLength(1)
  expect(db.inbox.getMessageById(botItemMailId(2))?.to_handle).toBe(`orca_session_id:${FIRST}`)
  put(laneFixture({ id: 'empty', slug: 'empty', currentChatId: FIRST, version: 4 }))
  await expect(move.handler({ ...fresh, laneVersion: 4 }, context)).rejects.toThrow(
    'lane_version_conflict'
  )
  put(
    laneFixture({ id: 'empty', slug: 'empty', currentChatId: FIRST, version: 5, state: 'archived' })
  )
  await expect(move.handler({ ...fresh, laneVersion: 5 }, context)).rejects.toThrow('lane_archived')
  items.ownerComment(item, 'Later', { kind: 'owner' })
  expect(await read({ after: 'e2' })).not.toHaveProperty('laneHandoffEventId')
})

it('can undo to the original chat after opening the first session', async () => {
  const { db, items, context, add, put } = routingFixture()
  const item = add()
  put(laneFixture({ id: 'empty', slug: 'empty', currentChatId: null, version: 2 }))
  await move.handler({ ...request(item), laneId: 'empty' }, context)
  put(laneFixture({ id: 'empty', slug: 'empty', currentChatId: FIRST, version: 3 }))
  await move.handler(
    { ...tools, laneId: 'empty', item, action: 'undoToChat', expectedVersion: 2, laneVersion: 3 },
    context
  )
  expect(items.get(item)?.laneId ?? null).toBeNull()
  expect(readInboxReply(db, { limit: 10 }).messages).toEqual([])
})

it.each(['refused', 'throw-before-insert', 'ABA'])(
  'reroutes an owed reply once after %s without another write',
  async (mode) => {
    const { db, runtime, context, add, remote, items } = routingFixture()
    const item = add()
    await move.handler(request(item), context)
    items.ownerComment(item, 'Continue', { kind: 'owner' })
    const gate = barrier()
    const host = await runtime.parts.chatHost.ensureStructuredAgentSessionHost()
    vi.spyOn(runtime.parts.chatHost, 'ensureStructuredAgentSessionHost').mockImplementationOnce(
      async () => {
        await gate.pause()
        if (mode === 'throw-before-insert') {
          throw new Error('old target gone')
        }
        return host
      }
    )
    const flush = () =>
      sendOwedBotItemMailOnce(
        remote,
        (mail) => sendBotItemMail(runtime, mail),
        (error) => {
          expect(mode).toBe('throw-before-insert')
          expect(error).toMatchObject({ cause: { message: 'old target gone' } })
        }
      )
    const sent = flush()
    await gate.ready
    await move.handler(
      { ...home, item, action: 'move', fromLaneId: 'lane-1', expectedVersion: 3 },
      context
    )
    if (mode === 'ABA') {
      await move.handler(
        { ...tools, item, action: 'move', fromLaneId: 'home', expectedVersion: 4 },
        context
      )
    }
    gate.release()
    await sent
    expect(items.owedMail(0).mails).toEqual([])
    expect(db.inbox.getMessageById(botItemMailId(3))?.to_handle).toBe(
      `orca_session_id:${mode === 'ABA' ? CLEAR : HOME}`
    )
    await flush()
    expect(readInboxReply(db, { limit: 10 }).messages).toHaveLength(1)
  }
)

it('limits move options and writes to the actual operator through the dispatcher', async () => {
  const { runtime, bot, items, add, put } = routingFixture()
  const dispatcher = new RpcDispatcher({ runtime, methods: [...BOT_LANE_METHODS, move] })
  type Transport = NonNullable<Parameters<typeof dispatcher.dispatch>[1]>
  const send = (transport: Transport, params?: unknown) =>
    dispatcher.dispatch(
      {
        id: 'test',
        authToken: '',
        method: params ? move.name : 'bots.lanes',
        params: params ?? { botId: bot.id }
      },
      transport
    )
  const paired: Transport = {
    pairedDeviceId: 'host',
    clientKind: 'runtime',
    callerScope: { kind: 'runtime-paired', grants: [] }
  }
  const scope = { kind: 'bot-share', botId: bot.id, accountId: 'alice' } as const
  const alice: Transport = { ...paired, pairedDeviceId: 'alice', callerScope: scope }
  bot.shares = ['alice', 'bob'].map((accountId) => ({
    kind: 'account',
    shareId: accountId,
    accountId,
    email: `${accountId}@example.com`,
    addedAt: 1,
    acceptedAt: 2
  }))
  put(laneFixture({ id: 'alice-tools', homeOf: { accountId: 'alice' }, currentChatId: null }))
  const ownerItem = add()
  const sharedItem = add('planned', ['alice'])
  const shared = { ...request(sharedItem), laneId: 'alice-tools', laneVersion: 1 }
  const options = async (transport: Transport, allowed: boolean) => {
    const response = await send(transport)
    expect(response).toMatchObject({
      ok: true,
      result: {
        lanes: expect.arrayContaining([expect.objectContaining({ canMoveItems: allowed })])
      }
    })
  }
  for (const transport of [
    { ...paired, pairedDeviceId: 'other' },
    { ...paired, clientCapabilities: [CLI_AGENT_CALLER_CLIENT_CAPABILITY] }
  ]) {
    await options(transport, false)
    expect((await send(transport, request(ownerItem))).ok).toBe(false)
  }
  expect(
    (
      await send(
        { clientKind: 'mobile', callerScope: { kind: 'mobile' }, pairedDeviceId: 'host' },
        request(ownerItem)
      )
    ).ok
  ).toBe(false)
  for (const viewedBy of ['owner', { accountId: 'bob' }] as const) {
    const view: Transport = { ...alice, callerScope: { ...scope, viewedBy } }
    await options(view, false)
    expect((await send(view, shared)).ok).toBe(false)
  }
  expect(items.get(sharedItem)?.version).toBe(1)
  expect(items.get(ownerItem)?.version).toBe(1)
  await options(paired, true)
  expect(await send(paired, request(ownerItem))).toMatchObject({ ok: true })
  await options(alice, true)
  expect(await send(alice, shared)).toMatchObject({ ok: true })
  bot.shares = []
  expect(
    (await send(alice, { ...shared, action: 'move', item: add('planned', ['alice']) })).ok
  ).toBe(false)
})

it('round trips lane event ids through the pre-capability reader without dropping history', async () => {
  const { items, context, add } = routingFixture()
  const item = add()
  await move.handler(request(item), context)
  await move.handler({ ...tools, item, action: 'undoToChat', expectedVersion: 2 }, context)
  const events = items.eventsBefore(item, 0, 2).map(eventViewOf)
  const legacy = botItemEventsForClient(events, { clientKind: 'runtime', clientCapabilities: [] })
  expect(
    BotItemShowReadSchema.parse({ item: makeTestBotItem(1), events: legacy }).events
  ).toMatchObject([
    { id: 'e2', data: { from: null, to: 'lane-1', toName: 'Tools' } },
    { id: 'e3', data: { from: 'lane-1', fromName: 'Tools', to: null } }
  ])
})

it('rejects a retired root, allows undo, and never carries an old cursor across reset', async () => {
  const { db, add, put, context, items } = routingFixture()
  const lane = laneFixture({
    id: 'retired',
    slug: 'retired',
    currentChatId: 'missing-root',
    version: 2
  })
  put(lane)
  const item = add()
  const target = { ...request(item), laneId: lane.id }
  await move.handler(target, context)
  const handoff = { ...continueMove(item), laneId: lane.id }
  await expect(move.handler(handoff, context)).rejects.toThrow('lane_session_unavailable')
  await move.handler(
    { ...tools, item, action: 'undoToChat', expectedVersion: 2, laneId: lane.id },
    context
  )
  await move.handler({ ...target, expectedVersion: 3 }, context)
  const replacement = await commitBotLaneReplacement(lane, FIRST, lane.currentChatId, false, {
    db,
    validate: () => {},
    save: async (next) => put(next),
    close: async () => ({ stopped: true }),
    carry: async () => {}
  })
  expect(replacement.version).toBe(3)
  await expect(
    move.handler({ ...handoff, laneVersion: 3, expectedVersion: 4, lastEventId: 'e4' }, context)
  ).rejects.toThrow('lane_version_conflict')
  expect(items.get(item)?.version).toBe(4)
  expect(readInboxReply(db, { limit: 10 }).messages).toEqual([])
})
