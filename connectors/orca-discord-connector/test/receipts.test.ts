import assert from 'node:assert/strict'
import { test } from 'node:test'
import { offlineRuntime } from './host.ts'
import { Discord } from '../src/discord.ts'
import { handlers } from '../src/handlers.ts'
import { sendReply } from '../src/actions.ts'
import { setup } from './inbox-fixture.ts'

test('a failed receipt deletion survives until silent settlement, with the original Discord message ID', async (t) => {
  const { a, message, logs } = await setup(t)
  await a.inbox.receive(message())
  const external = a.api.state.lookup('discord:msg:123')!.external
  const runtime = offlineRuntime(a.host)
  runtime.accounts.set(a.inbox.botId, a)
  const paths: string[] = []
  a.api.send = async () => '456'
  a.api.react = Discord.prototype.react
  t.mock.method(a.api, 'channel', async (id: string) => ({ id }))
  t.mock.method(a.api.client.rest, 'delete', async (path: string) => {
    paths.push(path)
    if (paths.length === 1) {
      throw new Error('offline')
    }
  })
  await sendReply(a.inbox, { conversation: { externalId: external }, replyId: 'r', text: 'ok' })
  assert.deepEqual(
    a.api.state.receipts().map((r) => r.message),
    ['123']
  )
  assert.match(logs.join('\n'), /clear reaction/)
  handlers(runtime).outboxSettled({ externalId: external })
  await a.serial.tail
  assert.deepEqual(a.api.state.receipts(), [])
  const path = '/channels/dm/messages/123/reactions/%F0%9F%91%80/@me'
  assert.deepEqual(paths, [path, path])
})

test('NO_REPLY settlement removes eyes without a reply or turn event and leaves other conversations alone', async (t) => {
  const { a, message, reactions } = await setup(t)
  await a.inbox.receive(message())
  await a.inbox.receive(message({ channelId: 'another', id: '789' }))
  const runtime = offlineRuntime(a.host)
  runtime.accounts.set(a.inbox.botId, a)
  handlers(runtime).outboxSettled({ externalId: a.api.state.lookup('discord:msg:123')!.external })
  await a.serial.tail
  assert.deepEqual([...reactions], ['789'])
})

test('archived threads and deleted messages settle receipts without a warning or retry', async (t) => {
  const { a, message, logs } = await setup(t)
  await a.inbox.receive(message())
  await a.inbox.receive(message({ id: '456' }))
  a.api.react = async (_channel, id) => {
    throw Object.assign(
      new Error('unavailable'),
      id === '123' ? { status: 400, code: 50083 } : { code: 10008 }
    )
  }
  assert.equal(a.api.state.receipts().length, 2)
  await a.inbox.clear()
  assert.deepEqual(a.api.state.receipts(), [])
  assert.deepEqual(logs, [])
  assert.equal(a.lastError, undefined)
})
