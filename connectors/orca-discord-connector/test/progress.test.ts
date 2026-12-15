import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MessageFlags } from 'discord.js'
import type { OrcaWorkerApi } from 'orca/worker'
import { handlers } from '../src/handlers.ts'
import { Runtime } from '../src/main.ts'
import { T0, setup, settle } from './progress-fixture.ts'

test('a short turn replies before the debounce and never posts a progress placeholder', async (t) => {
  const { seam, reply, progressSends, edits } = await setup(t)
  await seam({
    kind: 'activity',
    turnId: T0,
    text: 'Reading the question',
    steps: [{ title: 'Inspect files', status: 'in_progress' }]
  })
  t.mock.timers.tick(300)
  await settle()
  const answer = await reply('answer-short')
  assert.deepEqual(answer, { ok: true, status: 'posted', messageId: '501' })
  assert.equal(progressSends().length, 0)
  t.mock.timers.tick(3000)
  await settle()
  assert.equal(progressSends().length, 0)
  assert.equal(edits.length, 0)
})

test('a long turn posts one suppressed placeholder after 350ms, folds steps and coalesces edits at 750ms', async (t) => {
  const { external, seam, progressSends, edits } = await setup(t)
  const steps = Array.from({ length: 10 }, (_, i) => ({
    title: `Step ${i + 1}`,
    status: i === 0 ? ('completed' as const) : ('pending' as const)
  }))
  await seam({ kind: 'activity', turnId: T0, text: 'Reading the question', steps })
  t.mock.timers.tick(349)
  await settle()
  assert.equal(progressSends().length, 0)
  t.mock.timers.tick(1)
  await settle()
  assert.equal(progressSends().length, 1)
  const placeholder = progressSends()[0]
  assert.equal(placeholder.key, `progress:${external}:${T0}`)
  assert.equal(placeholder.body.flags, MessageFlags.SuppressNotifications)
  const content = String(placeholder.body.content)
  const lines = content.split('\n')
  assert.equal(lines.length, 8)
  assert.ok(lines.every((line) => line.startsWith('-# ')))
  assert.equal(lines[0], '-# ⏳ 处理中 · 0s')
  assert.equal(lines[1], '-# Reading the question')
  assert.equal(lines[2], '-# ✓ Step 1')
  assert.ok(content.includes('Step 5') && !content.includes('Step 6'))
  assert.equal(lines[7], '-# +5 more')
  const sentBefore = progressSends().length
  for (const text of ['Searching', 'Editing files', 'Running tests']) {
    await seam({ kind: 'activity', turnId: T0, text, steps })
    t.mock.timers.tick(100)
    await settle()
  }
  t.mock.timers.tick(449)
  await settle()
  assert.equal(edits.length, 0)
  t.mock.timers.tick(1)
  await settle()
  assert.equal(edits.length, 1)
  assert.match(edits[0].content, /Running tests/)
  assert.ok(!edits[0].content.includes('Searching'))
  t.mock.timers.tick(5000)
  await settle()
  assert.equal(edits.length, 1)
  assert.equal(progressSends().length, sentBefore)
})

test('turn-ended waits for sendReply, which posts the reply strictly before deleting progress', async (t) => {
  const { a, external, seam, reply, deletes, order, progressSends } = await setup(t)
  await seam({ kind: 'activity', turnId: T0, text: 'Working', steps: [] })
  t.mock.timers.tick(1500)
  await settle()
  const placeholder = progressSends()[0].id
  await seam({ kind: 'turn-ended', turnId: T0, stopReason: 'completed' })
  t.mock.timers.tick(5000)
  await settle()
  assert.deepEqual(deletes, [])
  const answer = await reply('answer-race')
  assert.deepEqual(answer, { ok: true, status: 'posted', messageId: '502' })
  assert.deepEqual(deletes, [placeholder])
  assert.equal(a.api.state.getProgress(external), undefined)
  const postedAt = order.indexOf('send:502')
  const deletedAt = order.indexOf(`delete:${placeholder}`)
  assert.ok(postedAt !== -1 && deletedAt !== -1)
  assert.ok(postedAt < deletedAt, `post must precede delete: ${order.join(',')}`)
  t.mock.timers.tick(60000)
  await settle()
  assert.deepEqual(deletes, [placeholder])
})

test('sendReply still reports success when clearing the placeholder fails', async (t) => {
  const { a, external, seam, reply, progressSends } = await setup(t)
  await seam({ kind: 'activity', turnId: T0, text: 'Working', steps: [] })
  t.mock.timers.tick(1500)
  await settle()
  assert.equal(progressSends().length, 1)
  a.api.delete = async () => {
    throw new Error('Discord unavailable')
  }
  const answer = await reply('answer-delete-fails')
  assert.deepEqual(answer, { ok: true, status: 'posted', messageId: '502' })
  assert.equal(a.api.state.getProgress(external)?.message, progressSends()[0].id)
})

test('outboxSettled clears a silent NO_REPLY placeholder without any sendReply', async (t) => {
  const { a, external, seam, deletes, progressSends, host } = await setup(t)
  await seam({ kind: 'activity', turnId: T0, text: 'Reading', steps: [] })
  t.mock.timers.tick(1500)
  await settle()
  const placeholder = progressSends()[0].id
  await seam({ kind: 'turn-ended', turnId: T0, stopReason: 'completed', stateOnly: true })
  const runtime = new Runtime({ host } as unknown as OrcaWorkerApi)
  runtime.accounts.set(a.inbox.botId, a)
  const h = handlers(runtime)
  h.outboxSettled({ externalId: external, conversation: { externalId: external } })
  await settle()
  await a.serial.tail
  assert.deepEqual(deletes, [placeholder])
  assert.equal(a.api.state.getProgress(external), undefined)
})

test('streamProgress off and watched-channel notices post and edit nothing', async (t) => {
  const off = await setup(t, 'off')
  await off.seam({ kind: 'activity', turnId: T0, text: 'Working', steps: [] })
  t.mock.timers.tick(10000)
  await settle()
  assert.equal(off.sent.length, 0)
  assert.equal(off.edits.length, 0)

  const noticed = await setup(t, 'status')
  noticed.a.api.state.set(`extnotice:${noticed.external}`, '1')
  await noticed.seam({ kind: 'activity', turnId: T0, text: 'Working', steps: [] })
  t.mock.timers.tick(10000)
  await settle()
  assert.equal(noticed.sent.length, 0)
  assert.equal(noticed.edits.length, 0)
})

test('catchUp sweeps leftover progress rows and clears the table best-effort', async (t) => {
  const { a, deletes } = await setup(t)
  a.api.state.setProgress({
    external: 'discord-bot:orphan:thread1',
    turn: T0,
    channel: 'thread1',
    message: '999',
    at: T0
  })
  await a.serial.run(() => a.catchUp(true))
  assert.deepEqual(deletes, ['999'])
  assert.deepEqual(a.api.state.listProgress(), [])

  a.api.state.setProgress({
    external: 'discord-bot:orphan:thread2',
    turn: T0,
    channel: 'thread2',
    message: '998',
    at: T0
  })
  a.api.delete = async () => {
    throw new Error('Discord unavailable')
  }
  await a.serial.run(() => a.catchUp(true))
  assert.deepEqual(a.api.state.listProgress(), [])
})

test('a turn-ended placeholder without a reply is removed by the 45s fallback sweep', async (t) => {
  const { seam, deletes, progressSends } = await setup(t)
  await seam({ kind: 'activity', turnId: T0, text: 'Working', steps: [] })
  t.mock.timers.tick(1500)
  await settle()
  const placeholder = progressSends()[0].id
  await seam({ kind: 'turn-ended', turnId: T0, stopReason: 'completed' })
  t.mock.timers.tick(44999)
  await settle()
  assert.deepEqual(deletes, [])
  t.mock.timers.tick(1)
  await settle()
  assert.deepEqual(deletes, [placeholder])
})

test('turn-progress in thinking mode renders subtext lines with an escaped italic reasoning tail', async (t) => {
  const { seam, progressSends } = await setup(t, 'thinking')
  await seam({
    kind: 'turn-progress',
    turnId: T0,
    phase: 'thinking',
    summary: 'Planning the fix',
    reasoningTail: `first\nsecond *x* ${'x'.repeat(300)}`,
    steps: [
      { title: 'Inspect', status: 'completed' },
      { title: 'Plan 🚀', status: 'in_progress' },
      { title: 'Verify', status: 'pending' }
    ]
  })
  t.mock.timers.tick(350)
  await settle()
  const content = String(progressSends()[0].body.content)
  const lines = content.split('\n')
  assert.equal(lines[0], '-# 🧠 思考中 · 0s')
  assert.equal(lines[1], '-# Planning the fix')
  assert.equal(lines.length, 4)
  assert.ok(lines[2].startsWith('-# *first second \\*x\\* '))
  assert.ok(lines[2].endsWith('*'))
  assert.equal(lines[3], '-# ✓ Inspect\u3000▸ Plan\u3000· Verify')
})

test('turn-progress in status mode keeps phase headings but never renders the reasoning tail', async (t) => {
  const { seam, progressSends, edits } = await setup(t, 'status')
  await seam({
    kind: 'turn-progress',
    turnId: T0,
    phase: 'tool',
    summary: 'Reading files',
    reasoningTail: 'private chain of thought'
  })
  t.mock.timers.tick(350)
  await settle()
  const first = String(progressSends()[0].body.content)
  assert.equal(first, '-# 🛠 执行中 · 0s\n-# Reading files')
  assert.ok(!first.includes('private chain of thought'))
  await seam({
    kind: 'turn-progress',
    turnId: T0,
    phase: 'answering',
    summary: 'Writing the reply',
    reasoningTail: 'still private'
  })
  t.mock.timers.tick(350)
  await settle()
  assert.equal(edits.length, 1)
  assert.equal(edits[0].content, '-# ✍️ 生成回复中 · 0s\n-# Writing the reply')
  assert.ok(!edits[0].content.includes('still private'))
})

test('phase and tool transitions flush early once 350ms passed since the last edit', async (t) => {
  const { seam, progressSends, edits } = await setup(t, 'thinking')
  await seam({
    kind: 'turn-progress',
    turnId: T0,
    phase: 'thinking',
    summary: 'Planning',
    steps: []
  })
  t.mock.timers.tick(350)
  await settle()
  assert.equal(progressSends().length, 1)
  t.mock.timers.tick(200)
  await seam({
    kind: 'turn-progress',
    turnId: T0,
    phase: 'tool',
    summary: 'Running a command',
    toolName: 'bash',
    steps: []
  })
  await settle()
  assert.equal(edits.length, 0)
  t.mock.timers.tick(149)
  await settle()
  assert.equal(edits.length, 0)
  t.mock.timers.tick(1)
  await settle()
  assert.equal(edits.length, 1)
  assert.match(edits[0].content, /🛠 执行中/)
  assert.match(edits[0].content, /Running a command/)
  t.mock.timers.tick(351)
  await seam({
    kind: 'turn-progress',
    turnId: T0,
    phase: 'tool',
    summary: 'Reading a file',
    toolName: 'read',
    steps: []
  })
  await settle()
  t.mock.timers.tick(1)
  await settle()
  assert.equal(edits.length, 2)
  assert.match(edits[1].content, /Reading a file/)
})

test('a 429 edit backs off by max(retryAfter, 1500ms) and keeps the longer gap for the turn', async (t) => {
  const { a, seam, progressSends, edits } = await setup(t, 'status')
  await seam({
    kind: 'turn-progress',
    turnId: T0,
    phase: 'thinking',
    summary: 'Start',
    steps: []
  })
  t.mock.timers.tick(350)
  await settle()
  assert.equal(progressSends().length, 1)
  const original = a.api.edit
  const attempts: number[] = []
  let limited = true
  a.api.edit = async (channel, id, body) => {
    attempts.push(Date.now())
    if (limited) {
      limited = false
      throw Object.assign(new Error('rate limit'), { status: 429, retryAfter: 3000 })
    }
    return original(channel, id, body)
  }
  t.mock.timers.tick(450)
  await seam({ kind: 'activity', turnId: T0, text: 'Step A', steps: [] })
  await settle()
  t.mock.timers.tick(300)
  await settle()
  assert.equal(attempts.length, 1)
  t.mock.timers.tick(500)
  await seam({ kind: 'activity', turnId: T0, text: 'Step B', steps: [] })
  await settle()
  t.mock.timers.tick(2499)
  await settle()
  assert.equal(attempts.length, 1)
  t.mock.timers.tick(1)
  await settle()
  assert.equal(attempts.length, 2)
  assert.equal(edits.length, 1)
  assert.match(edits[0].content, /Step B/)
  t.mock.timers.tick(100)
  await seam({ kind: 'activity', turnId: T0, text: 'Step C', steps: [] })
  await settle()
  t.mock.timers.tick(2899)
  await settle()
  assert.equal(edits.length, 1)
  t.mock.timers.tick(1)
  await settle()
  assert.equal(edits.length, 2)
  assert.match(edits[1].content, /Step C/)
})

test('a 429 with a short retryAfter still waits the 1500ms floor', async (t) => {
  const { a, seam, progressSends, edits } = await setup(t, 'status')
  await seam({
    kind: 'turn-progress',
    turnId: T0,
    phase: 'thinking',
    summary: 'Start',
    steps: []
  })
  t.mock.timers.tick(350)
  await settle()
  assert.equal(progressSends().length, 1)
  const original = a.api.edit
  const attempts: number[] = []
  let limited = true
  a.api.edit = async (channel, id, body) => {
    attempts.push(Date.now())
    if (limited) {
      limited = false
      throw Object.assign(new Error('rate limit'), { status: 429, retryAfter: 400 })
    }
    return original(channel, id, body)
  }
  await seam({ kind: 'activity', turnId: T0, text: 'Work', steps: [] })
  await settle()
  t.mock.timers.tick(750)
  await settle()
  assert.equal(attempts.length, 1)
  t.mock.timers.tick(1499)
  await settle()
  assert.equal(attempts.length, 1)
  t.mock.timers.tick(1)
  await settle()
  assert.equal(attempts.length, 2)
  assert.equal(edits.length, 1)
})
