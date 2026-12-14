import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { ChannelType, PermissionFlagsBits as Perm } from 'discord.js'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  inspectToken,
  invitePermissionBits,
  listForums,
  requiredPermissions
} from '../src/discovery.ts'
import { keyFor } from '../src/config.ts'
import { Runtime } from '../src/main.ts'
import { testHost } from './host.ts'

const TOKEN = 'MTIzNDU2Nzg5MDEyMzQ1Njc4.FAKE_SECRET_TOKEN.AbCdEfGhIjKlMnOpQrStUvWxYz'
const BOT_ID = '111111111111111111'
const APP_ID = '222222222222222222'
const GUILD_ID = '333333333333333333'
const ROLE_BOT = '444444444444444444'
const ROLE_ADMIN = '555555555555555555'
const OWNER_1 = '666666666666666666'
const OWNER_2 = '777777777777777777'
const FORUM_PRIVATE = '888888888888888881'
const FORUM_PUBLIC = '888888888888888882'
const FORUM_HIDDEN = '888888888888888883'
const FORUM_FULL_TAGS = '888888888888888884'

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

function mockDiscordFetch(
  t: TestContext,
  routes: Record<string, (url: URL, init?: RequestInit) => Response>
) {
  const seen: { url: string; auth: string | null; redirect: string | undefined }[] = []
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    )
    assert.equal(url.origin, 'https://discord.com')
    assert.ok(url.pathname.startsWith('/api/v10/'))
    const headers = new Headers(init?.headers)
    seen.push({ url: url.toString(), auth: headers.get('Authorization'), redirect: init?.redirect })
    assert.equal(init?.redirect, 'error')
    const key = url.pathname.slice('/api/v10'.length) + url.search
    const handler = routes[key] ?? routes[url.pathname.slice('/api/v10'.length)]
    if (!handler) {
      throw new Error(`Unexpected Discord path: ${key}`)
    }
    return handler(url, init)
  })
  return seen
}

test('inspectToken verifies bot, intent flags (1<<18 and 1<<19), invite bits, personal owner and guilds', async (t) => {
  for (const [flags, expectedIntent] of [
    [0, false],
    [1 << 18, true],
    [1 << 19, true]
  ] as const) {
    const seen = mockDiscordFetch(t, {
      '/users/@me': () =>
        jsonResponse({
          id: BOT_ID,
          username: 'orca_bot',
          global_name: 'Orca Bot',
          discriminator: '0',
          bot: true
        }),
      '/oauth2/applications/@me': () =>
        jsonResponse({
          id: APP_ID,
          flags,
          owner: { id: OWNER_1, username: 'alice', global_name: 'Alice', bot: false }
        }),
      '/users/@me/guilds': () =>
        jsonResponse([
          { id: '333333333333333339', name: 'Zeta', icon: null },
          { id: GUILD_ID, name: 'Alpha', icon: 'abc' }
        ])
    })
    const result = await inspectToken(TOKEN)
    assert.equal(result.bot.id, BOT_ID)
    assert.equal(result.bot.username, 'orca_bot')
    assert.equal(result.messageContentIntent, expectedIntent)
    assert.equal(
      result.inviteUrl,
      `https://discord.com/oauth2/authorize?client_id=${APP_ID}&permissions=${invitePermissionBits}&scope=bot`
    )
    assert.equal(
      invitePermissionBits,
      Perm.ViewChannel |
        Perm.ReadMessageHistory |
        Perm.SendMessages |
        Perm.SendMessagesInThreads |
        Perm.ManageThreads |
        Perm.EmbedLinks |
        Perm.AttachFiles |
        Perm.AddReactions |
        Perm.ManageChannels
    )
    assert.deepEqual(result.owners, [
      { id: OWNER_1, username: 'alice', globalName: 'Alice', label: 'Alice (@alice)' }
    ])
    assert.deepEqual(
      result.guilds.map((g) => g.name),
      ['Alpha', 'Zeta']
    )
    assert.ok(seen.every((s) => s.auth === `Bot ${TOKEN}`))
    assert.ok(!JSON.stringify(result).includes(TOKEN))
  }
})

test('inspectToken extracts accepted team members only and skips bots/pending invites', async (t) => {
  mockDiscordFetch(t, {
    '/users/@me': () => jsonResponse({ id: BOT_ID, username: 'team_bot', bot: true }),
    '/oauth2/applications/@me': () =>
      jsonResponse({
        id: APP_ID,
        flags: 1 << 19,
        owner: { id: '999999999999999999', username: 'team_placeholder', bot: false },
        team: {
          members: [
            { membership_state: 2, user: { id: OWNER_1, username: 'alice', global_name: 'Alice' } },
            { membership_state: 1, user: { id: '777777777777777770', username: 'pending' } },
            { membership_state: 2, user: { id: BOT_ID, username: 'team_bot', bot: true } },
            { membership_state: 2, user: { id: OWNER_2, username: 'bob' } },
            { membership_state: 2, user: { id: OWNER_1, username: 'alice', global_name: 'Alice' } }
          ]
        }
      }),
    '/users/@me/guilds': () => jsonResponse([])
  })
  const result = await inspectToken(TOKEN)
  assert.deepEqual(result.owners, [
    { id: OWNER_1, username: 'alice', globalName: 'Alice', label: 'Alice (@alice)' },
    { id: OWNER_2, username: 'bob', globalName: null, label: '@bob' }
  ])
})

test('inspectToken rejects 401 and token echo without ever leaking the token', async (t) => {
  mockDiscordFetch(t, {
    '/users/@me': () => jsonResponse({ message: `401: Unauthorized ${TOKEN}` }, 401),
    '/oauth2/applications/@me': () => jsonResponse({ message: '401' }, 401),
    '/users/@me/guilds': () => jsonResponse({ message: '401' }, 401)
  })
  await assert.rejects(
    () => inspectToken(TOKEN),
    (err: unknown) => {
      assert.ok(err instanceof Error)
      assert.match(err.message, /Invalid Bot Token/)
      assert.ok(!err.message.includes(TOKEN))
      return true
    }
  )

  mockDiscordFetch(t, {
    '/users/@me': () => jsonResponse({ id: BOT_ID, username: TOKEN, bot: true }),
    '/oauth2/applications/@me': () => jsonResponse({ id: APP_ID, flags: 0 }),
    '/users/@me/guilds': () => jsonResponse([])
  })
  await assert.rejects(
    () => inspectToken(TOKEN),
    (err: unknown) => {
      assert.ok(err instanceof Error)
      assert.ok(!err.message.includes(TOKEN))
      return true
    }
  )
})

test('listForums filters GuildForum, computes overwrites, private hints, Administrator, and 6-tag gaps', async (t) => {
  const baseEveryone = Perm.ViewChannel | Perm.ReadMessageHistory | Perm.SendMessages
  const botRolePerms =
    Perm.SendMessagesInThreads |
    Perm.ManageThreads |
    Perm.EmbedLinks |
    Perm.AttachFiles |
    Perm.AddReactions

  const channels = [
    { id: '888888888888888880', type: ChannelType.GuildText, name: 'general', position: 0 },
    {
      id: '888888888888888889',
      type: ChannelType.GuildAnnouncement,
      name: 'release-alerts',
      position: 5,
      permission_overwrites: [
        { id: GUILD_ID, type: 0, allow: '0', deny: Perm.ViewChannel.toString() },
        { id: ROLE_BOT, type: 0, allow: Perm.ViewChannel.toString(), deny: '0' }
      ]
    },
    {
      id: FORUM_PRIVATE,
      type: ChannelType.GuildForum,
      name: 'orca-items',
      position: 2,
      permission_overwrites: [
        { id: GUILD_ID, type: 0, allow: '0', deny: Perm.ViewChannel.toString() },
        {
          id: ROLE_BOT,
          type: 0,
          allow: Perm.ViewChannel.toString(),
          deny: Perm.AddReactions.toString()
        },
        {
          id: BOT_ID,
          type: 1,
          allow: (Perm.AddReactions | Perm.ManageChannels).toString(),
          deny: '0'
        }
      ],
      available_tags: [{ name: 'planned' }, { name: 'done' }]
    },
    {
      id: FORUM_PUBLIC,
      type: ChannelType.GuildForum,
      name: 'public-forum',
      position: 1,
      permission_overwrites: [],
      available_tags: [
        { name: 'planned' },
        { name: 'in_progress' },
        { name: 'needs_you' },
        { name: 'waiting' },
        { name: 'done' },
        { name: 'canceled' }
      ]
    },
    {
      id: FORUM_HIDDEN,
      type: ChannelType.GuildForum,
      name: 'hidden-forum',
      position: 3,
      permission_overwrites: [
        { id: GUILD_ID, type: 0, allow: '0', deny: Perm.ViewChannel.toString() }
      ],
      available_tags: []
    },
    {
      id: FORUM_FULL_TAGS,
      type: ChannelType.GuildForum,
      name: 'full-tags',
      position: 4,
      permission_overwrites: [
        { id: GUILD_ID, type: 0, allow: '0', deny: Perm.ViewChannel.toString() },
        {
          id: ROLE_BOT,
          type: 0,
          allow: Perm.ViewChannel.toString(),
          deny: (Perm.SendMessages | Perm.SendMessagesInThreads).toString()
        }
      ],
      available_tags: Array.from({ length: 18 }, (_, i) => ({ name: `custom_${i}` }))
    }
  ]

  mockDiscordFetch(t, {
    [`/guilds/${GUILD_ID}/channels`]: () => jsonResponse(channels),
    [`/guilds/${GUILD_ID}/roles`]: () =>
      jsonResponse([
        { id: GUILD_ID, permissions: baseEveryone.toString() },
        { id: ROLE_BOT, permissions: botRolePerms.toString() }
      ]),
    [`/guilds/${GUILD_ID}/members/${BOT_ID}`]: () => jsonResponse({ roles: [ROLE_BOT] })
  })

  const res = await listForums(TOKEN, GUILD_ID, BOT_ID)
  assert.deepEqual(
    res.forums.map((f) => f.id),
    [FORUM_PUBLIC, FORUM_PRIVATE, FORUM_HIDDEN, FORUM_FULL_TAGS]
  )
  assert.deepEqual(res.textChannels, [
    {
      id: '888888888888888880',
      name: 'general',
      type: ChannelType.GuildText,
      isPrivateHint: false,
      canView: true
    },
    {
      id: '888888888888888889',
      name: 'release-alerts',
      type: ChannelType.GuildAnnouncement,
      isPrivateHint: true,
      canView: true
    }
  ])

  const pub = res.forums[0]
  assert.equal(pub.isPrivateHint, false)
  assert.deepEqual(pub.missingTags, [])
  assert.equal(pub.tagRoomOk, true)
  assert.equal(pub.permissions.ManageChannels, false)
  assert.equal(pub.permissions.ViewChannel, true)

  const priv = res.forums[1]
  assert.equal(priv.isPrivateHint, true)
  assert.equal(priv.availableTagCount, 2)
  assert.deepEqual(priv.missingTags, ['in_progress', 'needs_you', 'waiting', 'canceled'])
  assert.equal(priv.tagRoomOk, true)
  for (const key of Object.keys(requiredPermissions) as (keyof typeof requiredPermissions)[]) {
    assert.equal(priv.permissions[key], true, `Expected ${key} to be true`)
  }

  const hidden = res.forums[2]
  assert.equal(hidden.isPrivateHint, true)
  for (const key of Object.keys(requiredPermissions) as (keyof typeof requiredPermissions)[]) {
    assert.equal(
      hidden.permissions[key],
      false,
      `Expected ${key} to be false when ViewChannel denied`
    )
  }

  const full = res.forums[3]
  assert.equal(full.availableTagCount, 18)
  assert.equal(full.missingTags.length, 6)
  assert.equal(full.tagRoomOk, false)
  assert.equal(full.permissions.SendMessages, false)
  assert.equal(full.permissions.SendMessagesInThreads, false)
  assert.equal(full.permissions.EmbedLinks, false)
  assert.equal(full.permissions.AttachFiles, false)

  // Administrator grants every required permission regardless of channel denies
  mockDiscordFetch(t, {
    [`/guilds/${GUILD_ID}/channels`]: () => jsonResponse([channels[4]]),
    [`/guilds/${GUILD_ID}/roles`]: () =>
      jsonResponse([
        { id: GUILD_ID, permissions: '0' },
        { id: ROLE_ADMIN, permissions: Perm.Administrator.toString() }
      ]),
    [`/guilds/${GUILD_ID}/members/${BOT_ID}`]: () => jsonResponse({ roles: [ROLE_ADMIN] })
  })
  const adminRes = await listForums(TOKEN, GUILD_ID, BOT_ID)
  assert.equal(adminRes.forums[0].isAdministrator, true)
  assert.equal(adminRes.forums[0].isPrivateHint, true)
  for (const key of Object.keys(requiredPermissions) as (keyof typeof requiredPermissions)[]) {
    assert.equal(adminRes.forums[0].permissions[key], true)
  }
})

test('listForums accepts Chinese status tags with emoji as complete and reports only truly missing ones', async (t) => {
  const chinese = [
    { name: '计划中', emoji: { id: null, name: '⚪' } },
    { name: '进行中', emoji: { id: null, name: '🟡' } },
    { name: '待你决定', emoji: { id: null, name: '🟠' } },
    { name: '等待中', emoji: { id: null, name: '⏳' } },
    { name: '已完成', emoji: { id: null, name: '✅' } },
    { name: '已取消', emoji: { id: null, name: '🚫' } }
  ]
  mockDiscordFetch(t, {
    [`/guilds/${GUILD_ID}/channels`]: () =>
      jsonResponse([
        {
          id: FORUM_PUBLIC,
          type: ChannelType.GuildForum,
          name: 'localized',
          position: 0,
          permission_overwrites: [],
          available_tags: chinese
        },
        {
          id: FORUM_PRIVATE,
          type: ChannelType.GuildForum,
          name: 'partial',
          position: 1,
          permission_overwrites: [],
          available_tags: [
            { name: '已规划', emoji: { id: null, name: '🟣' } },
            { name: 'waiting', emoji: { id: null, name: '🟡' } }
          ]
        }
      ]),
    [`/guilds/${GUILD_ID}/roles`]: () =>
      jsonResponse([{ id: GUILD_ID, permissions: Perm.ViewChannel.toString() }]),
    [`/guilds/${GUILD_ID}/members/${BOT_ID}`]: () => jsonResponse({ roles: [] })
  })
  const res = await listForums(TOKEN, GUILD_ID, BOT_ID)
  assert.deepEqual(res.forums[0].missingTags, [])
  assert.equal(res.forums[0].tagRoomOk, true)
  assert.deepEqual(res.forums[1].missingTags, ['in_progress', 'needs_you', 'done', 'canceled'])
})

test('Runtime settings RPCs use saved encrypted token or inline token, expose active lanes, and never leak token', async (t) => {
  const secretsMap = new Map<string, string>()
  const storageMap = new Map<string, unknown>()
  const logs: string[] = []
  const host = testHost(t, {
    async call(method) {
      if (method === 'channel.bots.list') {
        return {
          bots: [
            {
              id: 'bot-1',
              name: 'My Bot',
              paused: false,
              config: {
                guildId: GUILD_ID,
                forumId: FORUM_PRIVATE,
                ownerIds: [OWNER_1],
                defaultInboundLaneId: 'lane-active',
                enabled: true,
                allowWrites: false
              }
            }
          ]
        }
      }
      if (method === 'channel.botItems.lanes') {
        return {
          lanes: [
            { id: 'lane-active', slug: 'ops', name: 'Operations', state: 'active' },
            { id: 'lane-old', slug: 'old', name: 'Archived', state: 'archived' }
          ]
        }
      }
      return { ok: true }
    }
  })

  const orca = {
    host,
    storage: {
      async get(key: string) {
        return storageMap.get(key) ?? null
      },
      async set(key: string, val: unknown) {
        storageMap.set(key, val)
      },
      async delete(key: string) {
        storageMap.delete(key)
      }
    },
    secrets: {
      async get(key: string) {
        return secretsMap.get(key) ?? null
      },
      async set(key: string, val: string) {
        secretsMap.set(key, val)
      },
      async delete(key: string) {
        secretsMap.delete(key)
      }
    },
    log(msg: string) {
      logs.push(msg)
    }
  } as unknown as OrcaWorkerApi

  const runtime = new Runtime(orca)

  const initialList = (await runtime.settings('list', {})) as Record<string, unknown>[]
  assert.equal(initialList.length, 1)
  assert.equal(initialList[0].hasToken, false)
  assert.equal(initialList[0].draft, null)
  assert.deepEqual(initialList[0].lanes, [{ id: 'lane-active', slug: 'ops', name: 'Operations' }])

  // Verify & Load with inline token persists encrypted secret immediately without leaking token
  mockDiscordFetch(t, {
    '/users/@me': () => jsonResponse({ id: BOT_ID, username: 'saved_bot', bot: true }),
    '/oauth2/applications/@me': () =>
      jsonResponse({ id: APP_ID, flags: 1 << 18, owner: { id: OWNER_1, username: 'alice' } }),
    '/users/@me/guilds': () => jsonResponse([{ id: GUILD_ID, name: 'Studio' }])
  })
  const inspected = (await runtime.settings('inspectToken', {
    botId: 'bot-1',
    token: TOKEN
  })) as Record<string, unknown>
  assert.equal(inspected.tokenSaved, true)
  assert.equal(secretsMap.get(keyFor('bot-1')), TOKEN)
  assert.ok(!JSON.stringify(inspected).includes(TOKEN))
  assert.equal((inspected.bot as { username: string }).username, 'saved_bot')

  // Save draft strips any secret fields and restores cleanly on reopen
  await runtime.settings('saveDraft', {
    botId: 'bot-1',
    draft: {
      token: TOKEN,
      secret: TOKEN,
      guildId: GUILD_ID,
      forumId: FORUM_PRIVATE,
      watchedChannelIds: ['888888888888888880'],
      watchedIncludeBots: true,
      ownerIds: [OWNER_1],
      extraOwners: `${OWNER_2}, ${TOKEN}`,
      defaultInboundLaneId: 'lane-active',
      enabled: true,
      allowWrites: false,
      inspection: inspected
    }
  })
  assert.ok(!JSON.stringify([...storageMap.values()]).includes(TOKEN))

  const reopened = (await runtime.settings('list', {})) as Record<string, unknown>[]
  assert.equal(reopened[0].hasToken, true)
  const draft = reopened[0].draft as Record<string, unknown>
  assert.equal(draft.guildId, GUILD_ID)
  assert.equal(draft.forumId, FORUM_PRIVATE)
  assert.deepEqual(draft.watchedChannelIds, ['888888888888888880'])
  assert.equal(draft.extraOwners, OWNER_2)
  assert.ok(!JSON.stringify(reopened).includes(TOKEN))

  // listForums without explicit botUserId falls back to /users/@me using saved encrypted token
  mockDiscordFetch(t, {
    '/users/@me': () => jsonResponse({ id: BOT_ID, username: 'saved_bot', bot: true }),
    [`/guilds/${GUILD_ID}/channels`]: () => jsonResponse([]),
    [`/guilds/${GUILD_ID}/roles`]: () => jsonResponse([{ id: GUILD_ID, permissions: '0' }]),
    [`/guilds/${GUILD_ID}/members/${BOT_ID}`]: () => jsonResponse({ roles: [] })
  })
  const forums = await runtime.settings('listForums', { botId: 'bot-1', guildId: GUILD_ID })
  assert.ok(!JSON.stringify(forums).includes(TOKEN))
  assert.equal((forums as { botUserId: string }).botUserId, BOT_ID)

  // clearDraft removes draft cleanly
  await runtime.settings('clearDraft', { botId: 'bot-1' })
  const afterClear = (await runtime.settings('list', {})) as Record<string, unknown>[]
  assert.equal(afterClear[0].draft, null)
  assert.ok(!logs.join('\n').includes(TOKEN))
})
