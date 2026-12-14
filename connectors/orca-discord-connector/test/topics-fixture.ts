import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import type { Item } from '../src/config.ts'
import { State } from '../src/state.ts'

export const item: Item = {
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

export async function store(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'topics-'))
  const db = new State(dir)
  t.after(async () => {
    if (db.db.isOpen) {
      db.close()
    }
    await rm(dir, { recursive: true, force: true })
  })
  return { db, dir }
}

export function fakeApi(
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
