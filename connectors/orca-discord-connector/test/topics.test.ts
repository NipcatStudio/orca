import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Item } from '../src/config.ts'
import { State } from '../src/state.ts'
import { finishTopic, syncRoot } from '../src/topics.ts'

const item: Item = {
  uid: 'u',
  ownerBotId: 'b',
  number: 1,
  chatId: 'c',
  status: 'working',
  title: 'Example',
  description: null,
  source: { kind: 'chat', title: null },
  doneMeans: null,
  questionEvent: null,
  waitEvent: null,
  snoozedUntil: null,
  lastEventId: 0,
  lastActivityAt: 1,
  createdAt: 1,
  updatedAt: 1,
  closedAt: null
}

async function store(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'topics-'))
  const db = new State(dir)
  t.after(async () => {
    if (db.db.isOpen) {
      db.close()
    }
    await rm(dir, { recursive: true, force: true })
  })
  return { db }
}

function fakeApi(
  log: string[],
  options: { reactError?: unknown; removeError?: unknown } = {}
) {
  return {
    async create() {
      log.push('create')
      return 'thread-1'
    },
    async update(thread: string, root: string, _card: unknown, status: string) {
      log.push(`update ${thread} ${root} ${status}`)
      return 'root-2'
    },
    async archive(thread: string) {
      log.push(`archive ${thread}`)
    },
    async send() {
      return 'message'
    },
    async edit() {},
    async react(thread: string, message: string, emoji: string, remove = false) {
      log.push(`react ${thread} ${message} ${emoji}${remove ? ' remove' : ''}`)
      if (remove && options.removeError) {
        throw options.removeError
      }
      if (!remove && options.reactError) {
        throw options.reactError
      }
    }
  }
}

test('done Item reacts on the root before archiving and marks the topic closed', async (t) => {
  const { db } = await store(t)
  const log: string[] = []
  const api = fakeApi(log)
  await syncRoot(db, api, item, 'account')
  const done = { ...item, status: 'done' as const }
  const topic = (await syncRoot(db, api, done, 'account'))!
  await finishTopic(db, api, done, topic)
  assert.deepEqual(log, [
    'create',
    'update thread-1 thread-1 done',
    'react thread-1 root-2 ✅',
    'archive thread-1'
  ])
  assert.equal(db.topic('u')?.closed, 1)
})

test('missing Add Reactions permission still archives a done Item and closes the topic', async (t) => {
  const { db } = await store(t)
  const log: string[] = []
  const api = fakeApi(log, { reactError: new Error('Missing Permissions') })
  await syncRoot(db, api, item, 'account')
  const done = { ...item, status: 'done' as const }
  const topic = (await syncRoot(db, api, done, 'account'))!
  await finishTopic(db, api, done, topic)
  assert.deepEqual(log, [
    'create',
    'update thread-1 thread-1 done',
    'react thread-1 root-2 ✅',
    'archive thread-1'
  ])
  assert.equal(db.topic('u')?.closed, 1)
})

test('canceled Item archives directly without a done reaction', async (t) => {
  const { db } = await store(t)
  const log: string[] = []
  const api = fakeApi(log)
  await syncRoot(db, api, item, 'account')
  const canceled = { ...item, status: 'canceled' as const }
  const topic = (await syncRoot(db, api, canceled, 'account'))!
  await finishTopic(db, api, canceled, topic)
  assert.deepEqual(log, ['create', 'update thread-1 thread-1 canceled', 'archive thread-1'])
  assert.equal(db.topic('u')?.closed, 1)
})

test('reopened Item unarchives, clears closed, and best-effort removes the done reaction', async (t) => {
  const { db } = await store(t)
  const log: string[] = []
  const api = fakeApi(log, { removeError: { status: 404 } })
  await syncRoot(db, api, item, 'account')
  const done = { ...item, status: 'done' as const }
  const topic = (await syncRoot(db, api, done, 'account'))!
  await finishTopic(db, api, done, topic)
  log.length = 0
  await syncRoot(db, api, item, 'account')
  assert.deepEqual(log, ['update thread-1 root-2 in_progress', 'react thread-1 root-2 ✅ remove'])
  assert.equal(db.topic('u')?.closed, 0)
})
