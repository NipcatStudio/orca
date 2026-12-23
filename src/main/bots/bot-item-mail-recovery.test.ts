import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { BOT_ITEM_MAIL_SENDER } from '#shared/bots/items/bot-item-mail-sender'
import { readInboxReply } from '../runtime/orchestration/db/messages/inbox-reply-read'
import { sendOwedBotItemMailOnce } from './items/bot-item-owed-mail'
import { expect, it, vi, onTestFinished } from 'vitest'
import { memoryBotItemsRemote } from '../runtime/rpc/methods/orchestration/messaging/bot-recipient.test-fixture'
import { BOT_ITEM_OWNER_MOVE_LANE_METHOD as move } from '../runtime/rpc/methods/bots-items-owner-move-lane'
import { botItemMailId, sendBotItemMail } from '../runtime/rpc/methods/bots/items/items-mail'
import {
  FIRST,
  HOME,
  CLEAR,
  routingFixture,
  tools,
  home,
  request
} from './bot-lane-routing.test-fixture'

it('splits only still-owed changes after a failed batch and stops at a second refusal', async () => {
  const { db, add, context, items, remote, runtime } = routingFixture()
  const a = add(),
    b = add()
  await move.handler(request(a), context)
  await move.handler(request(b), context)
  items.ownerStatus({ uids: [a, b], to: 'planned', comment: 'Continue' }, { kind: 'owner' })
  const attempts: number[][] = []
  await sendOwedBotItemMailOnce(
    remote,
    async (mail) => {
      attempts.push(mail.changes.map(({ event }) => event.id))
      if (attempts.length === 1) {
        await move.handler(
          { ...home, item: b, action: 'move', fromLaneId: 'lane-1', expectedVersion: 3 },
          context
        )
        return false
      }
      return mail.id === 5 ? false : sendBotItemMail(runtime, mail)
    },
    (error) => {
      throw error
    }
  )
  expect(attempts).toEqual([[5, 6], [5], [6]])
  expect(readInboxReply(db, { limit: 10 }).messages).toHaveLength(1)
  expect(db.inbox.getMessageById(botItemMailId(6))?.to_handle).toBe(`orca_session_id:${HOME}`)
  expect(items.owedMail(0).mails.map((mail) => mail.id)).toEqual([5])
})
it.each(['committed', 'unknown'])(
  'does not retry an insert whose outcome is %s',
  async (outcome) => {
    const { db, add, context, items, remote, runtime } = routingFixture()
    const item = add()
    await move.handler(request(item), context)
    items.ownerComment(item, 'Continue', { kind: 'owner' })
    const original = db.messages.insertMessage.bind(db.messages)
    vi.spyOn(db.messages, 'insertMessage').mockImplementation((...args) => {
      if (outcome === 'committed') {
        original(...args)
      }
      throw new Error('insert interrupted')
    })
    let attempts = 0
    await sendOwedBotItemMailOnce(
      remote,
      (mail) => {
        attempts++
        return sendBotItemMail(runtime, mail)
      },
      (error) => {
        expect(error).toMatchObject({ message: 'insert interrupted' })
      }
    )
    expect(attempts).toBe(1)
    expect(readInboxReply(db, { limit: 10 }).messages).toHaveLength(outcome === 'committed' ? 1 : 0)
    expect(items.owedMail(0).mails).toHaveLength(outcome === 'committed' ? 0 : 1)
  }
)

it.each(['merge', 'split', 'partial-ack', 'ack-rejected', 'notify-failed'])(
  'reconciles each event after interrupted delivery and regrouping: %s',
  async (mode) => {
    const { db, add, context, items, remote, runtime } = routingFixture()
    const a = add()
    const b = add()
    const merge = mode === 'merge'
    await move.handler(request(a), context)
    await move.handler({ ...request(b), ...(merge ? home : tools) }, context)
    items.ownerStatus({ uids: [a, b], to: 'planned', comment: 'Continue' }, { kind: 'owner' })
    const groups = () =>
      items.owedMail(0).mails.map((mail) => mail.changes.map(({ event }) => event.id))
    expect(groups()).toEqual(merge ? [[5], [6]] : [[5, 6]])
    const flush = (store = memoryBotItemsRemote(items)) =>
      sendOwedBotItemMailOnce(
        store,
        (mail) => sendBotItemMail(runtime, mail),
        (error) => {
          throw error
        }
      )
    if (mode === 'ack-rejected') {
      vi.spyOn(remote, 'markMailSent').mockRejectedValueOnce(new Error('ack failed'))
      await expect(flush(remote)).rejects.toThrow('ack failed')
    } else {
      if (mode === 'notify-failed') {
        vi.spyOn(runtime.parts.mail, 'notifyMessageArrived').mockImplementationOnce(() => {
          throw new Error('lost wake')
        })
      }
      expect(await sendBotItemMail(runtime, items.owedMail(0).mails[0]!)).toBe(true)
      if (mode === 'partial-ack') {
        items.markMailSent([5])
      }
    }
    expect(readInboxReply(db, { limit: 10 }).messages).toHaveLength(1)
    await move.handler(
      {
        ...(merge ? tools : home),
        item: b,
        action: 'move',
        fromLaneId: merge ? 'home' : 'lane-1',
        expectedVersion: 3
      },
      context
    )
    expect(groups()).toEqual(merge ? [[5, 6]] : mode === 'partial-ack' ? [[6]] : [[5], [6]])
    await flush()
    await flush()
    expect(groups()).toEqual([])
    const inbox = readInboxReply(db, { limit: 10 }).messages.toReversed()
    expect(inbox.map((row) => row.to_handle)).toEqual(
      (merge ? [CLEAR, CLEAR] : [CLEAR]).map((id) => `orca_session_id:${id}`)
    )
    const payloads = inbox.map((row) => JSON.parse(row.payload!).botItems)
    const first = expect.objectContaining({ uid: a, eventId: 'e5' })
    const second = expect.objectContaining({ uid: b, eventId: 'e6' })
    expect(payloads).toEqual(merge ? [[first], [second]] : [[first, second]])
    expect(inbox.map((row) => row.id)).toEqual((merge ? [5, 6] : [5]).map(botItemMailId))
  }
)

it('finds the acknowledged head of a later batch of the same write', async () => {
  const { db, add, context, items, remote, runtime } = routingFixture()
  const a = add(),
    b = add(),
    c = add()
  await move.handler(request(a), context)
  for (const uid of [b, c]) {
    await move.handler({ ...request(uid), ...home }, context)
  }
  items.ownerStatus({ uids: [a, b, c], to: 'planned', comment: 'Continue' }, { kind: 'owner' })
  for (const mail of items.owedMail(0).mails) {
    expect(await sendBotItemMail(runtime, mail)).toBe(true)
  }
  items.markMailSent([7, 8])
  await move.handler({ ...request(c), fromLaneId: 'home', expectedVersion: 3 }, context)
  const flush = () =>
    sendOwedBotItemMailOnce(
      remote,
      (mail) => sendBotItemMail(runtime, mail),
      (error) => {
        throw error
      }
    )
  await flush()
  await flush()
  expect(items.owedMail(0).mails).toEqual([])
  const messages = readInboxReply(db, { limit: 10 }).messages.toReversed()
  expect(messages.map((row) => row.id)).toEqual([botItemMailId(7), botItemMailId(8)])
  expect(messages.flatMap((row) => JSON.parse(row.payload!).botItems)).toEqual([
    expect.objectContaining({ uid: a, eventId: 'e7' }),
    expect.objectContaining({ uid: b, eventId: 'e8' }),
    expect.objectContaining({ uid: c, eventId: 'e9' })
  ])
})

it.each(['sender', 'uid', 'kind', 'first', 'cross-action', 'payload', 'handoff'])(
  'leaves an unverifiable %s receipt owed without replay',
  async (mode) => {
    const { db, add, items, remote, runtime } = routingFixture()
    const uid = add()
    items.ownerStatus({ uids: [uid], to: 'working', comment: 'Continue' }, { kind: 'owner' })
    const payload = JSON.stringify({
      botItems: [
        ...(mode === 'first' ? [{ uid, eventId: 'e3', kind: 'status' }] : []),
        {
          uid: mode === 'uid' ? 'wrong' : uid,
          eventId: 'e2',
          kind: mode === 'kind' ? 'status' : 'commented'
        },
        ...(mode === 'cross-action' ? [{ uid, eventId: 'e1', kind: 'made' }] : [])
      ],
      laneHandoff: mode === 'handoff' ? { itemVersion: 2, lastEventId: 'e2' } : undefined
    })
    db.messages.insertMessage({
      id: botItemMailId(2),
      from: mode === 'sender' ? 'other' : BOT_ITEM_MAIL_SENDER,
      to: `orca_session_id:${HOME}`,
      subject: 'Conflicting receipt',
      orcaAuthored: 'item-mail',
      payload: mode === 'payload' ? 'not-json' : payload
    })
    const errors: unknown[] = []
    const flush = () =>
      sendOwedBotItemMailOnce(
        remote,
        (mail) => sendBotItemMail(runtime, mail),
        (error) => errors.push(error)
      )
    await flush()
    await flush()
    expect(errors).toHaveLength(2)
    expect(items.owedMail(0).mails.map((mail) => mail.id)).toEqual([2])
    expect(readInboxReply(db, { limit: 10 }).messages).toHaveLength(1)
  }
)

function drain({ remote, runtime }: ReturnType<typeof routingFixture>) {
  return sendOwedBotItemMailOnce(
    remote,
    (mail) => sendBotItemMail(runtime, mail),
    (error) => {
      throw error
    }
  )
}

it.each(['first', 'second'])(
  'keeps a delivered batch when forgetBot clears its %s member',
  async (position) => {
    const fixture = routingFixture()
    const { db, items, context, add, bot, runtime, remote } = fixture
    const a = add(),
      b = add()
    await move.handler(request(a), context)
    await move.handler(request(b), context)
    items.ownerStatus({ uids: [a, b], to: 'planned', comment: 'Continue' }, { kind: 'owner' })
    vi.spyOn(remote, 'markMailSent')
      .mockRejectedValueOnce(new Error('ack failed'))
      .mockRejectedValueOnce(new Error('ack failed'))
    await expect(drain(fixture)).rejects.toThrow('ack failed')
    const first = position === 'first'
    const retired = first ? a : b
    const survivor = first ? b : a
    const other = { ...bot, id: 'bot-2', name: 'Other', chatSessionId: FIRST }
    runtime.parts.bots.records.list = () => [bot, other]
    items.reassign(
      retired,
      {
        kind: 'bot',
        botId: other.id,
        name: other.name,
        chatId: FIRST,
        source: { kind: 'home', title: 'Home Chat' }
      },
      { kind: 'owner' },
      { expectedVersion: 3 }
    )
    await expect(drain(fixture)).rejects.toThrow('ack failed')
    runtime.parts.bots.records.list = () => [bot]
    expect(items.forgetBot(other.id)).toMatchObject({ closedItems: 1, clearedOwedMail: 2 })
    await move.handler(
      { ...home, item: survivor, action: 'move', fromLaneId: 'lane-1', expectedVersion: 3 },
      context
    )
    expect(items.owedMail(0).mails.map((m) => m.id)).toEqual([first ? 6 : 5])
    await drain(fixture)
    await drain(fixture)
    expect(items.owedMail(0).mails).toEqual([])
    expect(
      readInboxReply(db, { limit: 10 })
        .messages.toReversed()
        .map((row) => JSON.parse(row.payload!).botItems)
    ).toEqual([
      [
        expect.objectContaining({ uid: a, eventId: 'e5' }),
        expect.objectContaining({ uid: b, eventId: 'e6' })
      ],
      [expect.objectContaining({ uid: retired, eventId: 'e7' })]
    ])
  }
)

it('reopens a retired batch across processes and delivers only the outstanding group of its write', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-item-mail-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const files = { items: join(dir, 'items.sqlite'), inbox: join(dir, 'inbox.sqlite') }
  const writer = fileURLToPath(new URL('./bot-item-retired-mail.test-fixture.ts', import.meta.url))
  await promisify(execFile)(
    process.execPath,
    ['--import', 'tsx', writer, files.items, files.inbox, CLEAR],
    { windowsHide: true }
  )
  const fixture = routingFixture(files)
  const { db, items } = fixture
  expect(items.owedMail(0).mails.map((m) => m.id)).toEqual([4, 6])
  await drain(fixture)
  await drain(fixture)
  expect(items.owedMail(0).mails).toEqual([])
  expect(
    readInboxReply(db, { limit: 10 })
      .messages.toReversed()
      .map((row) => [row.id, row.to_handle, JSON.parse(row.payload!).botItems])
  ).toEqual([
    [
      botItemMailId(4),
      `orca_session_id:${CLEAR}`,
      [
        expect.objectContaining({ uid: 'a', eventId: 'e4' }),
        expect.objectContaining({ uid: 'b', eventId: 'e5' })
      ]
    ],
    [
      botItemMailId(6),
      `orca_session_id:${HOME}`,
      [expect.objectContaining({ uid: 'c', eventId: 'e6' })]
    ]
  ])
})
