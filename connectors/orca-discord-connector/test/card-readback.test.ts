import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ChannelType, ContainerComponent, MessageFlagsBitField } from 'discord.js'
import { doneV2 } from '../src/buttons.ts'
import type { Config } from '../src/config.ts'
import { Discord } from '../src/discord.ts'
import { parseMessage } from '../src/messages.ts'
import { State } from '../src/state.ts'
import { OWNER, THREAD, V2, DONE } from './cards-v2-fixture.ts'
test('reading a V2 card back returns its text instead of an empty message', async () => {
  const card = doneV2(
    { prompt: '发版方式', answer: '推送时机 → 合并发版', origin: 'discord', summary: '' },
    'x'
  )
  const expected = `✅ **已确认**：发版方式\n> 推送时机 → 合并发版${DONE}`
  const Real = ContainerComponent as unknown as new (data: unknown) => unknown
  for (const components of [card.components, card.components.map((c) => new Real(c))]) {
    const parsed = await parseMessage({ id: '1', content: '', components })
    assert.equal(parsed.text, expected)
  }
})

test('editCard picks the V2 or classic body from the stored message flags', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cards-v2-edit-'))
  const state = new State(dir)
  const api = new Discord(
    { guildId: 'guild', forumId: 'forum', ownerIds: [OWNER] } as Config,
    state
  )
  t.after(async () => {
    await api.client.destroy()
    state.close()
    await rm(dir, { recursive: true, force: true })
  })
  Object.defineProperty(api.client, 'user', { value: { id: 'self' }, writable: true })
  const edits: unknown[] = []
  let flags = new MessageFlagsBitField(V2)
  api.client.channels.fetch = (async () => ({
    type: ChannelType.PublicThread,
    guildId: 'guild',
    viewable: true,
    isDMBased: () => false,
    isSendable: () => true,
    isVoiceBased: () => false,
    messages: {
      fetch: async () => ({
        author: { id: 'self' },
        flags,
        edit: async (b: unknown) => edits.push(b)
      })
    }
  })) as never
  const seen: boolean[] = []
  const build = (v2: boolean) => {
    seen.push(v2)
    return v2 ? { flags: V2, components: [] } : { content: 'x', embeds: [] }
  }
  await api.editCard(THREAD, 'm', build as never)
  flags = new MessageFlagsBitField(0)
  await api.editCard(THREAD, 'm', build as never)
  assert.deepEqual(seen, [true, false])
  assert.ok(!('content' in (edits[0] as object)))
  assert.equal((edits[1] as { content: string }).content, 'x')
})
