import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PermissionFlagsBits as Perm } from 'discord.js'
import type { OrcaWorkerApi } from 'orca/worker'
import { inspectToken, invitePermissionBits } from '../src/discovery.ts'
import { keyFor } from '../src/config.ts'
import { Runtime } from '../src/main.ts'
import { testHost } from './host.ts'
import {
  TOKEN,
  BOT_ID,
  APP_ID,
  GUILD_ID,
  OWNER_1,
  OWNER_2,
  FORUM_PRIVATE,
  jsonResponse,
  mockDiscordFetch
} from './discovery-fixture.ts'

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
