import { expect, it } from 'vitest'
import { join } from 'node:path'
import type { BotMemoryHistoryRow } from '#shared/bots/soul-memory/bot-memory-history'
import { createBotMemoryHistory } from './soul-memory/bot-memory-history'
import { createBotMemoryRecord } from './soul-memory/bot-memory-record'
import { tidyUpForgotten } from './bot-memory-tidy-up-forgotten'
import { tidyUpFormat } from './soul-memory/bot-memory-tidy-up-format'
import { TIDY_UP_FAILURES } from './soul-memory/bot-memory-tidy-up'
import { withOwnerAnswers } from './bot-memory-tidy-up-chats'

const NOW = 1_800_000_000_000
const ORIGINAL = '- 2026-01-01 Prefer concise weekly reports'
const OTHER = '- 2026-01-01 Keep the blue folder'

function setup() {
  const folder = 'bot-home'
  const path = join(folder, 'MEMORY.md')
  const files = new Map([[path, `${ORIGINAL}\n${OTHER}\n`]])
  let stored: string | null = null
  const fs = {
    readText: async (name: string) => files.get(name) ?? null,
    writeText: async (name: string, text: string) => (files.set(name, text), true),
    replaceText: async (name: string, before: string, text: string) => {
      if (files.get(name) !== before) {
        return false
      }
      files.set(name, text)
      return true
    },
    makeDirectory: async () => {}
  }
  const history = createBotMemoryHistory(
    {
      read: async () => stored,
      write: async (_id, text) => {
        stored = text
      },
      bots: async () => []
    },
    () => NOW
  )
  const record = createBotMemoryRecord(fs, history)
  return { files, fs, record, folder, path }
}

async function prepared(at: number, words: string, files: { name: string; text: string }[] = []) {
  const rig = setup()
  await rig.record.forget('bot', rig.folder, 'Prefer concise weekly reports', { kind: 'owner' })
  const history = await rig.record.history('bot')
  const memory = rig.files.get(rig.path)!
  const guard = tidyUpForgotten(history, NOW + 1)
  const format = tidyUpFormat({
    memory,
    files,
    chats: [{ title: null, lines: [{ by: 'owner', text: words, at }] }],
    today: '2026-01-02',
    pilot: false,
    forgotten: guard
  })
  const apply = async (fact: string) =>
    format.apply(
      { memory: rig.record, fs: rig.fs },
      {
        botId: 'bot',
        folder: rig.folder,
        reply: `BEGIN MEMORY.md\n${OTHER}\n${fact}\n- 2026-01-02 Keep the amber folder\nEND MEMORY.md`
      }
    )
  return { ...rig, format, apply }
}

it.each([NOW - 1, NOW])(
  'blocks exact and lightly reworded additions from old chats at %i',
  async (at) => {
    for (const fact of [
      '- 2026-01-02 Prefer concise weekly reports',
      '- 2026-01-02 Prefer concise weekly report'
    ]) {
      const rig = await prepared(at, 'Prefer concise weekly reports')
      expect(rig.format.prompt).not.toContain('Prefer concise weekly reports')
      await rig.apply(fact)
      expect(rig.files.get(rig.path)).not.toContain('concise weekly')
      expect(rig.files.get(rig.path)).toContain('amber folder')
    }
  }
)

it('accepts a later explicit restatement without placing its original wording in the prompt', async () => {
  const rig = await prepared(NOW + 1, 'Prefer concise weekly reports')
  expect(rig.format.prompt).not.toContain('Prefer concise weekly reports')
  expect(rig.format.prompt).toContain('[restated fact 1]')
  await rig.apply('- 2026-01-02 [restated fact 1]')
  expect(rig.files.get(rig.path)).toContain('Prefer concise weekly reports')
})

it('requires fresh owner words, not a question, a quoted copy, a bot reply or discarded context', async () => {
  const rig = setup()
  const text = 'Prefer concise weekly reports'
  await rig.record.forget('bot', rig.folder, text, { kind: 'bot', sessionId: 'chat' })
  const history = await rig.record.history('bot')
  const make = () => tidyUpForgotten(history, NOW + 2)
  const stale = make()
  stale.screenChats(
    [
      {
        title: null,
        lines: [
          { by: 'owner', at: NOW + 1, text },
          { by: 'owner', at: NOW + 1, text: 'x'.repeat(40_100) }
        ]
      }
    ],
    false
  )
  expect(stale.blocked(ORIGINAL)).toBe(true)
  const negative = make()
  negative.screenChats(
    [
      {
        title: null,
        lines: [
          { by: 'owner', at: NOW + 1, text: `> ${text}` },
          { by: 'bot', at: NOW + 1, text },
          { by: 'owner', at: NOW + 1, question: text, text: 'No' },
          { by: 'owner', at: NOW + 1, text: `Forget ${text}` }
        ]
      }
    ],
    false
  )
  expect(negative.blocked(ORIGINAL)).toBe(true)
  const positive = make()
  positive.screenChats(
    withOwnerAnswers(
      [],
      [{ at: NOW + 1, title: 'Routine', pairs: [{ question: 'What format?', answer: text }] }],
      NOW
    ),
    false
  )
  expect(positive.blocked(ORIGINAL)).toBe(false)
  expect(tidyUpForgotten(history, NOW + 15 * 86_400_000).blocked(ORIGINAL)).toBe(false)
  expect(
    tidyUpForgotten(
      history.map((row) => ({ ...row, by: { kind: 'tidy-up' } })),
      NOW
    ).blocked(ORIGINAL)
  ).toBe(false)
})

it('makes no change for a blocked-only draft and keeps unrelated facts distinct', async () => {
  const rig = await prepared(NOW, 'Prefer concise weekly reports', [
    { name: 'archive', text: ORIGINAL }
  ])
  const outcome = await rig.format.apply(
    { memory: rig.record, fs: rig.fs },
    {
      botId: 'bot',
      folder: rig.folder,
      reply: `BEGIN MEMORY.md\n${OTHER}\n${ORIGINAL}\nEND MEMORY.md`
    }
  )
  expect(outcome).toMatchObject({ learned: [], moved: 0, merged: 0 })
  expect(await rig.record.history('bot')).toHaveLength(1)
  expect(rig.format.prompt).not.toContain('Prefer concise weekly reports')
  const guard = tidyUpForgotten(await rig.record.history('bot'), NOW)
  expect(guard.blocked('- 2026-01-02 Prefer detailed monthly reports')).toBe(false)
})

it('rejects unrelated later messages and redacts secrets from all supplied context', async () => {
  const secret = 'password=imaginary-value'
  const rig = await prepared(NOW + 1, `Keep the amber folder ${secret}`, [
    { name: 'notes', text: `Prior ${secret}` }
  ])
  expect(rig.format.prompt).not.toContain(secret)
  await rig.apply('- 2026-01-02 Prefer concise weekly reports')
  expect(rig.files.get(rig.path)).not.toContain('concise weekly')
  const history: BotMemoryHistoryRow[] = [
    {
      id: 'one',
      at: NOW,
      by: { kind: 'bot', sessionId: 'chat' },
      undoable: false,
      change: { added: [], removed: [{ line: '- 2026-01-01 password=[redacted]', after: null }] }
    }
  ]
  expect(tidyUpForgotten(history, NOW + 1).blocked(`- 2026-01-02 ${secret}`)).toBe(true)
})

it('archives dated removals, retains undated facts, detects concurrent removals and supports Undo', async () => {
  const rig = setup()
  const initial = `${ORIGINAL}\n${OTHER}\n- A permanent note\n`
  rig.files.set(rig.path, initial)
  const format = tidyUpFormat({
    memory: initial,
    files: [],
    chats: [],
    today: '2026-01-02',
    pilot: false
  })
  const outcome = await format.apply(
    { memory: rig.record, fs: rig.fs },
    { botId: 'bot', folder: rig.folder, reply: `BEGIN MEMORY.md\n${OTHER}\nEND MEMORY.md` }
  )
  expect(outcome).not.toHaveProperty('error')
  expect(rig.files.get(join(rig.folder, 'memory', 'archive.md'))).toContain(ORIGINAL)
  expect(rig.files.get(rig.path)).toContain('A permanent note')
  const row = (await rig.record.history('bot'))[0]
  expect(await rig.record.undo('bot', rig.folder, row.id)).toBe(true)
  expect(rig.files.get(rig.path)).toContain(ORIGINAL)
  const version = rig.record.version('bot')
  const stale = tidyUpFormat({
    memory: initial,
    files: [],
    chats: [],
    today: '2026-01-02',
    pilot: false,
    current: () => rig.record.version('bot') === version
  })
  await rig.record.forget('bot', rig.folder, 'Keep the blue folder', { kind: 'owner' })
  expect(
    await stale.apply(
      { memory: rig.record, fs: rig.fs },
      { botId: 'bot', folder: rig.folder, reply: `BEGIN MEMORY.md\n${OTHER}\nEND MEMORY.md` }
    )
  ).toEqual({ error: TIDY_UP_FAILURES.changed, alerted: false })
  expect(rig.files.get(rig.path)).not.toContain(OTHER)
})

it('files only copied index lines and refuses a concurrent deletion even without the version fence', async () => {
  const rig = setup()
  const format = tidyUpFormat({
    memory: rig.files.get(rig.path)!,
    files: [],
    chats: [],
    today: '2026-01-02',
    pilot: false
  })
  const apply = () =>
    format.apply(
      { memory: rig.record, fs: rig.fs },
      {
        botId: 'bot',
        folder: rig.folder,
        reply: `BEGIN MEMORY.md\n${OTHER}\nEND MEMORY.md\nBEGIN memory/notes.md\n${ORIGINAL}\nEND memory/notes.md`
      }
    )
  expect(await apply()).not.toHaveProperty('error')
  expect(rig.files.get(join(rig.folder, 'memory', 'notes.md'))).toContain(ORIGINAL)
  expect(await apply()).toEqual({ error: TIDY_UP_FAILURES.changed, alerted: false })
})
