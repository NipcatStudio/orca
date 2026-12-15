import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Item } from '../src/config.ts'
import { overview } from '../src/topics.ts'
import { testHost } from './host.ts'
import { setup } from './inbox-fixture.ts'
import { item } from './topics-fixture.ts'

const missing = (code = 10003) => Object.assign(new Error('missing'), { status: 404, code })

async function mapped(t: TestContext, status: Item['status'], oldError: Error = missing()) {
  const { a } = await setup(t)
  const { api } = a
  const { state } = api
  const current = { ...item, ownerBotId: 'bot', status, lastEventId: 2 }
  a.host = testHost(t, {
    async call(method, params) {
      if (method === 'channel.botItems.get') {
        return { item: current }
      }
      if (method === 'channel.seam.readMute') {
        return { muted: false }
      }
      if (method === 'channel.botItems.events') {
        return {
          events: [1, 2]
            .filter((id) => id > Number(params.afterEventId))
            .map((id) => ({
              id,
              kind: 'commented',
              actor: { kind: 'bot' },
              data: { text: String(id) }
            }))
        }
      }
      throw new Error('Unexpected host call')
    }
  })
  t.mock.method(api.client, 'isReady', () => true)
  state.save({
    uid: 'u',
    thread: 'old',
    root: 'old',
    forumId: 'forum',
    digest: overview(item).digest,
    cursor: 1,
    closed: 0
  })
  state.accept('old', '10')
  state.remember('event:u:1:0', '10', 'old')
  api.create = async () => `new-${api.config.forumId}`
  api.update = async () => 'old'
  const delivered: string[] = []
  t.mock.method(api, 'channel', async (id: string) => ({
    isThread: () => true,
    parentId: 'forum',
    async send({ content }: { content: string }) {
      if (id === 'old') {
        throw oldError
      }
      delivered.push(`${id}:${content}`)
      return { id: `msg-${content}` }
    }
  }))
  return { a, state, delivered, sync: () => a.sync(['u']) }
}

test('full sync retries off for archived mappings and accepts missing threads at fetch or delete', async (t) => {
  for (const missingAt of ['fetch', 'delete']) {
    const { a, state } = await mapped(t, 'done')
    const previous = { ...state.topic('u')!, closed: 1 }
    state.save(previous)
    await a.inbox.overrides.set('bot', 'u', 'off')
    const host = a.host
    a.host = testHost(t, {
      async call(name) {
        if (name === 'channel.botItems.list') {
          return { items: [] }
        }
        return host.call('channel.botItems.get', { itemUid: 'u' })
      }
    })
    let retry = false
    t.mock.method(a.api, 'thread', async () => {
      if (!retry) {
        throw Object.assign(new Error('unavailable'), { status: 503 })
      }
      if (missingAt === 'fetch') {
        throw Object.assign(new Error('missing'), { code: 10003 })
      }
      return {
        async delete() {
          throw Object.assign(new Error('missing'), { status: 404 })
        }
      }
    })
    await a.sync()
    assert.match(a.lastError ?? '', /delete topic.*503/)
    assert.deepEqual(state.topic('u'), previous)
    retry = true
    await a.sync()
    assert.equal(state.topic('u'), undefined)
    assert.deepEqual(state.cursors(), [])
    assert.equal(a.lastError, undefined)
  }
})

test('a deleted thread drops only the closed Item and its cursor without degrading', async (t) => {
  const { a, state, sync } = await mapped(t, 'done')
  state.accept('other', '99')
  a.api.update = async () => {
    throw missing()
  }
  await sync()
  assert.equal(a.summary().state, 'connected')
  assert.equal(state.topic('u'), undefined)
  assert.deepEqual(state.cursors(), [{ channel: 'other', message: '99' }])
})

test('a missing channel during echo rebuilds an open topic and replays comments once', async (t) => {
  const { a, state, delivered, sync } = await mapped(t, 'working')
  await sync()
  await sync()
  assert.equal(a.summary().state, 'connected')
  assert.equal(state.bound('old'), undefined)
  assert.equal(state.bound('new-forum')?.cursor, 2)
  assert.deepEqual(delivered, ['new-forum:1', 'new-forum:2'])
  assert.deepEqual(state.cursors(), [{ channel: 'new-forum', message: 'new-forum' }])
})

test('forum changes redirect comments before the first write, including legacy mappings', async (t) => {
  for (const legacy of [false, true]) {
    const { a, state, delivered, sync } = await mapped(t, 'working', new Error('old forum write'))
    if (legacy) {
      state.save({ ...state.topic('u')!, forumId: undefined })
    }
    a.api.config.forumId = 'destination'
    await sync()
    assert.equal(a.summary().state, 'connected')
    assert.equal(state.topic('u')?.forumId, 'destination')
    assert.equal(state.bound('old'), undefined)
    assert.deepEqual(delivered, ['new-destination:1', 'new-destination:2'])
  }
})

test('a missing root is recoverable while unrelated 404s preserve the binding and warning', async (t) => {
  const { a, state, sync } = await mapped(t, 'waiting')
  a.api.update = async () => {
    throw missing(10008)
  }
  await sync()
  assert.equal(a.summary().state, 'connected')
  assert.equal(state.topic('u')?.thread, 'new-forum')
  state.save({ ...state.topic('u')!, digest: '' })
  a.api.update = async () => {
    throw missing(10004)
  }
  await sync()
  assert.equal(a.summary().state, 'degraded')
  assert.equal(state.topic('u')?.digest, '')
})
