import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ChannelType } from 'discord.js'
import type { Config } from '../src/config.ts'
import { Discord } from '../src/discord.ts'
import { State } from '../src/state.ts'

const config: Config = {
  guildId: 'guild',
  forumId: 'forum',
  defaultInboundLaneId: 'w',
  ownerIds: ['owner'],
  allowWrites: false,
  enabled: true,
  watchedChannelIds: [],
  watchedIncludeBots: true,
  streamProgress: 'status',
  defaultTopicAgent: '',
  defaultTopicModel: '',
  defaultTopicEffort: ''
}

test('delete removes only bot-owned messages and tolerates already-gone ones', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'discord-delete-'))
  const state = new State(dir)
  const api = new Discord(config, state)
  t.after(async () => {
    await api.client.destroy()
    state.close()
    await rm(dir, { recursive: true, force: true })
  })
  Object.defineProperty(api.client, 'user', { value: { id: 'self' }, writable: true })
  const deleted: string[] = []
  const gone = { status: 404, code: 10008 }
  const messages = {
    fetch: async (id: string) => {
      if (id === 'missing') {
        throw gone
      }
      if (id === 'foreign') {
        return { author: { id: 'someone-else' }, delete: async () => {} }
      }
      return {
        author: { id: 'self' },
        delete: async () => {
          if (id === 'vanished') {
            throw gone
          }
          deleted.push(id)
        }
      }
    }
  }
  api.client.channels.fetch = (async () => ({
    type: ChannelType.GuildText,
    guildId: 'guild',
    isDMBased: () => false,
    isSendable: () => true,
    isVoiceBased: () => false,
    viewable: true,
    messages
  })) as unknown as typeof api.client.channels.fetch
  await api.delete('channel', 'own')
  await api.delete('channel', 'missing')
  await api.delete('channel', 'vanished')
  await assert.rejects(api.delete('channel', 'foreign'), /not owned by this bot/)
  assert.deepEqual(deleted, ['own'])
})
