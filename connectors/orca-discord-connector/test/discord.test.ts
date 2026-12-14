import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ChannelType, PermissionFlagsBits as Perm } from 'discord.js'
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

const chineseTags = [
  { id: 't-planned', name: '计划中', emoji: { id: null, name: '⚪' }, moderated: false },
  { id: 't-in-progress', name: '进行中', emoji: { id: null, name: '🟡' }, moderated: false },
  { id: 't-needs-you', name: '待你决定', emoji: { id: null, name: '🟠' }, moderated: false },
  { id: 't-waiting', name: '等待中', emoji: { id: null, name: '⏳' }, moderated: false },
  { id: 't-done', name: '已完成', emoji: { id: null, name: '✅' }, moderated: false },
  { id: 't-canceled', name: '已取消', emoji: { id: null, name: '🚫' }, moderated: false }
]
const root = {
  title: '#105 修复列表摘要',
  description: '详情',
  color: 0xeab308,
  fields: [{ name: '状态', value: '🟡 ◑ 进行中', inline: true }],
  footer: { text: 'Orca Item #105 · 🟡 ◑ 进行中' }
}
function fakeMeta(availableTags: unknown[], saved: unknown[][]) {
  return {
    id: 'forum',
    type: ChannelType.GuildForum,
    guildId: 'guild',
    viewable: true,
    availableTags,
    threads: {
      create: async (options: unknown) => {
        saved.push([options])
        return { id: 'thread-1' }
      }
    },
    setAvailableTags: async (tags: unknown[]) => {
      saved.push(tags)
      return { availableTags: tags }
    },
    guild: {
      members: {
        me: { permissionsIn: () => ({ has: (bit: bigint) => bit === Perm.ManageChannels }) }
      }
    }
  }
}

test('tags migrates legacy English status tags in place without adding or reordering tags', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'discord-tags-'))
  const state = new State(dir)
  const api = new Discord(config, state)
  t.after(async () => {
    await api.client.destroy()
    state.close()
    await rm(dir, { recursive: true, force: true })
  })
  const custom = { id: 't-custom', name: 'custom', emoji: null, moderated: true }
  const legacy = chineseTags.map((tag, i) => ({
    id: tag.id,
    name: ['planned', 'in_progress', 'needs_you', 'waiting', 'done', 'canceled'][i],
    emoji: null,
    moderated: false
  }))
  const saved: unknown[][] = []
  const forum = fakeMeta([...legacy, custom], saved)
  const tags = await api.tags(forum as never)
  assert.equal(saved.length, 1)
  assert.deepEqual(tags, [...chineseTags, custom])
  assert.equal(tags.length, 7)
  assert.equal(tags.find((tag) => tag.id === 't-waiting')?.name, '等待中')
  assert.deepEqual(tags.find((tag) => tag.id === 't-waiting')?.emoji, {
    id: null,
    name: '⏳'
  })
  assert.deepEqual(tags.at(-1), custom)
  const again = await api.tags({ ...forum, availableTags: tags } as never)
  assert.equal(saved.length, 1, 'migrated tags must not be rewritten')
  assert.deepEqual(again, [...chineseTags, custom])
})

test('tags appends missing status tags with emoji when room and ManageChannels allow', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'discord-tags-add-'))
  const state = new State(dir)
  const api = new Discord(config, state)
  t.after(async () => {
    await api.client.destroy()
    state.close()
    await rm(dir, { recursive: true, force: true })
  })
  const planned = chineseTags[0]!
  const saved: unknown[][] = []
  const forum = fakeMeta([planned], saved)
  const tags = await api.tags(forum as never)
  assert.equal(saved.length, 1)
  assert.equal(tags.length, 6)
  assert.deepEqual(tags[0], planned)
  assert.deepEqual(
    tags.slice(1).map((tag) => [tag.name, tag.emoji?.name]),
    [
      ['进行中', '🟡'],
      ['待你决定', '🟠'],
      ['等待中', '⏳'],
      ['已完成', '✅'],
      ['已取消', '🚫']
    ]
  )
})

test('tags migrates v0.5.1 Chinese tags and colors in place without adding tags', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'discord-tags-051-'))
  const state = new State(dir)
  const api = new Discord(config, state)
  t.after(async () => {
    await api.client.destroy()
    state.close()
    await rm(dir, { recursive: true, force: true })
  })
  const custom = { id: 't-custom', name: '自定义', emoji: null, moderated: true }
  const v051 = [
    { id: 't-planned', name: '已规划', emoji: { id: null, name: '🟣' }, moderated: true },
    { id: 't-in-progress', name: '进行中', emoji: { id: null, name: '🔵' }, moderated: false },
    { id: 't-needs-you', name: '待你拍板', emoji: { id: null, name: '🟠' }, moderated: true },
    { id: 't-waiting', name: '等待中', emoji: { id: null, name: '🟡' }, moderated: false },
    { id: 't-done', name: '已完成', emoji: { id: null, name: '✅' }, moderated: false },
    { id: 't-canceled', name: '已取消', emoji: { id: null, name: '⚪' }, moderated: false }
  ]
  const saved: unknown[][] = []
  const forum = fakeMeta([...v051, custom], saved)
  const tags = await api.tags(forum as never)
  assert.equal(saved.length, 1)
  assert.equal(tags.length, 7, 'migration must not add tags')
  assert.deepEqual(
    tags.map((tag) => [tag.id, tag.name, tag.emoji?.name, tag.moderated]),
    [
      ['t-planned', '计划中', '⚪', true],
      ['t-in-progress', '进行中', '🟡', false],
      ['t-needs-you', '待你决定', '🟠', true],
      ['t-waiting', '等待中', '⏳', false],
      ['t-done', '已完成', '✅', false],
      ['t-canceled', '已取消', '🚫', false],
      ['t-custom', '自定义', undefined, true]
    ]
  )
  const again = await api.tags({ ...forum, availableTags: tags } as never)
  assert.equal(saved.length, 1, 'migrated tags must not be rewritten again')
  assert.deepEqual(again, tags)
})

test('create and update send the preview line as content alongside the root embed', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'discord-card-'))
  const state = new State(dir)
  const api = new Discord(config, state)
  t.after(async () => {
    await api.client.destroy()
    state.close()
    await rm(dir, { recursive: true, force: true })
  })
  Object.defineProperty(api.client, 'user', { value: { id: 'self' }, writable: true })
  const preview = '🟡 ◑ 进行中 · 修复列表摘要'
  const custom = { id: 't-custom', name: 'custom', emoji: null, moderated: false }
  const created: unknown[] = []
  const threadEdits: unknown[] = []
  const messageEdits: unknown[] = []
  const forum = {
    id: 'forum',
    type: ChannelType.GuildForum,
    guildId: 'guild',
    viewable: true,
    availableTags: [...chineseTags, custom],
    threads: {
      create: async (options: unknown) => {
        created.push(options)
        return { id: 'thread-1' }
      }
    },
    setAvailableTags: async (tags: unknown[]) => ({ availableTags: tags }),
    guild: { members: { me: { permissionsIn: () => ({ has: () => true }) } } }
  }
  const threadChannel = {
    type: ChannelType.PublicThread,
    guildId: 'guild',
    parentId: 'forum',
    viewable: true,
    archived: false,
    appliedTags: ['t-in-progress', 't-custom'],
    isDMBased: () => false,
    isSendable: () => true,
    isVoiceBased: () => false,
    isThread: () => true,
    setArchived: async () => {},
    edit: async (body: unknown) => {
      threadEdits.push(body)
    },
    messages: {
      fetch: async () => ({
        author: { id: 'self' },
        edit: async (body: unknown) => {
          messageEdits.push(body)
        }
      })
    }
  }
  api.client.channels.fetch = (async (id: string) =>
    id === 'forum' ? forum : threadChannel) as never
  await api.create(root, 'in_progress', preview)
  const createdMessage = (created[0] as { message: Record<string, unknown> }).message
  assert.equal(createdMessage.content, preview)
  assert.equal((createdMessage.embeds as { title: string }[])[0]?.title, root.title)
  assert.deepEqual(createdMessage.allowedMentions, { parse: [], repliedUser: false })
  await api.update('thread-1', 'root-msg', root, 'in_progress', preview)
  assert.deepEqual(threadEdits[0], {
    name: '#105 修复列表摘要',
    appliedTags: ['t-in-progress', 't-custom']
  })
  assert.equal((messageEdits[0] as { content: string }).content, preview)
  assert.equal((messageEdits[0] as { embeds: { title: string }[] }).embeds[0]?.title, root.title)
})
