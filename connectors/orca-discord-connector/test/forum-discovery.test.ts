import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ChannelType, PermissionFlagsBits as Perm } from 'discord.js'
import { listForums, requiredPermissions } from '../src/discovery.ts'
import {
  TOKEN,
  BOT_ID,
  GUILD_ID,
  ROLE_BOT,
  ROLE_ADMIN,
  FORUM_PRIVATE,
  FORUM_PUBLIC,
  FORUM_HIDDEN,
  FORUM_FULL_TAGS,
  jsonResponse,
  mockDiscordFetch
} from './discovery-fixture.ts'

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
