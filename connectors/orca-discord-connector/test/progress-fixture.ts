import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import type { MessageCreateOptions } from 'discord.js'
import { sendReply } from '../src/actions.ts'
import { Account } from '../src/account.ts'
import type { StreamProgress } from '../src/config.ts'
import { testHost, testOverrides } from './host.ts'

export const T0 = 1_000_000

export async function setup(t: TestContext, streamProgress: StreamProgress = 'status') {
  try {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 })
  } catch {
    // Already enabled by an earlier setup in this test.
  }
  const dir = await mkdtemp(join(tmpdir(), 'progress-'))
  const logs: string[] = []
  const host = testHost(t, {
    async call(method: string) {
      if (method === 'channel.seam.leaveLines') {
        return { ok: true }
      }
      if (method === 'channel.seam.readMute') {
        return { muted: false }
      }
      throw new Error(`Unexpected host call ${method}`)
    }
  })
  const a = new Account(
    host,
    'bot',
    {
      guildId: 'guild',
      forumId: 'forum',
      defaultInboundLaneId: 'w',
      ownerIds: ['owner'],
      allowWrites: false,
      enabled: true,
      watchedChannelIds: [],
      watchedIncludeBots: true,
      streamProgress,
      defaultTopicAgent: '',
      defaultTopicModel: '',
      defaultTopicEffort: ''
    },
    dir,
    'test',
    () => {},
    (line) => logs.push(line),
    testOverrides()
  )
  t.after(async () => {
    await a.close()
    await rm(dir, { recursive: true, force: true })
  })
  const external = `${a.key}:thread1`
  a.api.state.bind({ channel: 'thread1', external, thread: 1, message: '100' })
  const sent: { id: string; key: string; body: MessageCreateOptions }[] = []
  const edits: { id: string; content: string }[] = []
  const deletes: string[] = []
  const order: string[] = []
  let next = 500
  a.api.send = async (_channel, key, body) => {
    const id = String(++next)
    order.push(`send:${id}`)
    sent.push({ id, key, body })
    return id
  }
  a.api.edit = async (_channel, id, body) => {
    order.push(`edit:${id}`)
    edits.push({ id, content: String(body.content) })
  }
  a.api.delete = async (_channel, id) => {
    order.push(`delete:${id}`)
    deletes.push(id)
  }
  const seam = (p: Record<string, unknown>) =>
    a.serial.run(() => a.event({ conversation: { externalId: external }, ...p }))
  const reply = (replyId: string, text = 'Final answer') =>
    a.serial.run(() =>
      sendReply(a.inbox, { conversation: { externalId: external }, text, replyId })
    )
  const progressSends = () => sent.filter((s) => s.key.startsWith('progress:'))
  return { a, external, sent, edits, deletes, order, host, seam, reply, progressSends, logs }
}

export const settle = async () => {
  for (let i = 0; i < 8; i++) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}
