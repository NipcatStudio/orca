import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Item } from '../src/config.ts'
import { echo, finishTopic, overview, syncRoot } from '../src/topics.ts'
import { item, store, fakeApi } from './topics-fixture.ts'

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

test('overview renders a plain-text root: no status prefix, scrubbed IDs, lane trailer and a 2000 char cap', () => {
  const waiting = {
    ...item,
    status: 'waiting' as const,
    laneId: 'lane-1',
    description:
      '# 背景\n\n\n承接主人经 `msg_976008c99ce0` 转交的优化 @everyone\n参见 ctx_abcdef123456 的记录，see ctx_abcdef123456 for more',
    doneMeans: '## 验收\n全部通过',
    waitReason: '等待 CI\n通过后发布'
  } as Item
  const lanes = [{ id: 'lane-1', name: '交付专线' }]
  const { root, digest } = overview(waiting, lanes)
  assert.equal(root.name, '#1 Example')
  assert.equal(
    root.content,
    '等待：等待 CI 通过后发布\n\n### 背景\n\n承接主人转交的优化 @\u200beveryone\n参见的记录，see for more\n\n**验收标准**\n### 验收\n全部通过\n-# 交付专线 · Item #1'
  )
  assert.notEqual(overview({ ...waiting, waitReason: '等待评审' } as Item, lanes).digest, digest)
  assert.equal(overview({ ...item } as Item).root.content, 'Example\n-# Item #1')

  const long = overview({
    ...item,
    description: `${'很长的说明。'.repeat(400)}`,
    doneMeans: '验收'.repeat(400)
  } as Item).root.content
  assert.ok(Array.from(long).length <= 2000)
  assert.match(long, /…（完整说明见 Orca）\n\n\*\*验收标准\*\*/)
  assert.ok(long.endsWith('\n-# Item #1'))
})

test('echo renders bot bodies without prefix and quotes owner replies', () => {
  const botEvent = {
    kind: 'commented',
    id: 1,
    actor: { kind: 'bot' },
    data: { text: '### 标题' },
    at: 1
  }
  assert.equal(echo(botEvent), '### 标题')
  assert.equal(
    echo({ ...botEvent, actor: { kind: 'owner' }, data: { text: '按方案 A' } }),
    '> 按方案 A\n-# 来自 Orca'
  )
  assert.equal(
    echo({ ...botEvent, actor: { kind: 'owner' }, data: { text: '第一行\n\n第二行' } }),
    '> 第一行\n>\n> 第二行\n-# 来自 Orca'
  )
})
