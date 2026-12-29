import { describe, expect, it } from 'vitest'
import type { BotLaneStore } from '#shared/bots/bot-lanes'
import {
  applyBotChatArchivesToStore,
  normalizeBotChatArchives,
  projectBotHomeLanes
} from './bot-lane-state'

const store = (): BotLaneStore => ({
  lanes: [],
  memberships: [],
  archivedChats: [
    { botId: 'bot-1', chatId: 'chat-1', archivedAt: 100 },
    { botId: 'bot-1', chatId: 'chat-restored', archivedAt: 100, restoredAt: 200 }
  ]
})

describe('bot chat archive persistence helpers', () => {
  it('adds, restores, and removes archive rows without touching other fields', () => {
    const initial = store()
    const archived = applyBotChatArchivesToStore(initial, [
      {
        botId: 'bot-1',
        chatId: 'chat-2',
        archive: { botId: 'bot-1', chatId: 'chat-2', archivedAt: 150 }
      },
      {
        botId: 'bot-1',
        chatId: 'chat-restored',
        archive: {
          botId: 'bot-1',
          chatId: 'chat-restored',
          archivedAt: 100,
          restoredAt: 300
        }
      }
    ])
    expect(archived.archivedChats).toEqual([
      { botId: 'bot-1', chatId: 'chat-1', archivedAt: 100 },
      { botId: 'bot-1', chatId: 'chat-restored', archivedAt: 100, restoredAt: 300 },
      { botId: 'bot-1', chatId: 'chat-2', archivedAt: 150 }
    ])
    const removed = applyBotChatArchivesToStore(archived, [
      { botId: 'bot-1', chatId: 'chat-1', archive: null },
      { botId: 'bot-1', chatId: 'chat-restored', archive: null },
      { botId: 'bot-1', chatId: 'chat-2', archive: null }
    ])
    expect(removed).toEqual({ lanes: [], memberships: [] })
    expect(applyBotChatArchivesToStore(archived, [])).toBe(archived)
    expect(
      applyBotChatArchivesToStore(archived, [
        {
          botId: 'bot-1',
          chatId: 'chat-2',
          archive: { botId: 'bot-1', chatId: 'chat-2', archivedAt: 150 }
        }
      ])
    ).toBe(archived)
  })

  it('drops malformed archive rows and keeps one row per bot chat', () => {
    const valid = { botId: 'bot-1', chatId: 'chat-1', archivedAt: 100 }
    expect(
      normalizeBotChatArchives([
        valid,
        { botId: 'bot-1', chatId: 'chat-1', archivedAt: 200 },
        { botId: '', chatId: 'chat-2', archivedAt: 100 },
        { botId: 'bot-1', chatId: 'chat-3', archivedAt: -1 }
      ])
    ).toEqual([{ botId: 'bot-1', chatId: 'chat-1', archivedAt: 200 }])
    const clean = [valid]
    expect(normalizeBotChatArchives(clean)).toBe(clean)
    expect(normalizeBotChatArchives(undefined)).toBeUndefined()
  })

  it('keeps archives when lane projection rewrites chat ids and creates Home', () => {
    const state: BotLaneStore = {
      lanes: [],
      memberships: [],
      archivedChats: [{ botId: 'bot-1', chatId: 'old-root', archivedAt: 100 }]
    }
    const bot = {
      id: 'bot-1',
      hostId: 'local',
      name: 'Bot',
      folderWorkspaceId: 'fw-1',
      agent: 'codex',
      chatSessionId: 'home-old',
      shares: []
    } as never
    const projected = projectBotHomeLanes(
      {
        ...state,
        lanes: [
          {
            id: 'lane-1',
            botId: 'bot-1',
            homeOf: 'owner',
            slug: 'home',
            name: 'Home',
            purpose: 'Home',
            charterRevision: 1,
            currentChatId: 'home-old',
            state: 'active',
            sortOrder: 0,
            version: 1,
            createdAt: 1,
            updatedAt: 1
          }
        ],
        memberships: [
          { laneId: 'lane-1', chatId: 'home-old', generation: 1, status: 'current', startedAt: 1 }
        ]
      },
      [bot],
      500,
      () => 'new-root'
    )
    expect(projected.archivedChats).toEqual(state.archivedChats)
    expect(projected.memberships[0]?.chatId).toBe('new-root')
    expect(projected.lanes[0]?.currentChatId).toBe('new-root')
  })
})
