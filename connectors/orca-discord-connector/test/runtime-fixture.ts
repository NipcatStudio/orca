import type { TestContext } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { State } from '../src/state.ts'
import type { Item } from '../src/config.ts'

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
