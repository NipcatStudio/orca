import { describe, expect, it } from 'vitest'
import type { BotChatTreeChat } from './chat-tree/bot-chat-tree'
import { botChatListView } from './chat-tree/bot-chat-tree-view'
import { partitionBotChatsByLanes } from './bot-lane-chat-membership'
import type { BotChatArchive, BotLaneView } from './bot-lanes'
import {
  activeBotChatArchives,
  botChatArchiveActive,
  botTempChatReferenceMatches,
  decideBotTempChatArchive,
  parseBotTempChatItemReference,
  restoredBotChatArchives,
  type BotTempChatArchiveItem
} from './bot-temp-chat-archive'

const closed = (closedAt = 100, status: BotTempChatArchiveItem['status'] = 'done') => ({
  status,
  closedAt
})
const open = (): BotTempChatArchiveItem => ({ status: 'working', closedAt: null })
const archiveAt = (archivedAt: number, restoredAt?: number): BotChatArchive => ({
  botId: 'bot-1',
  chatId: 'chat-1',
  archivedAt,
  ...(restoredAt === undefined ? {} : { restoredAt })
})

describe('bot-temp-chat-archive references', () => {
  it('reads an automation run title only when it names both an item and a review link', () => {
    const reference = parseBotTempChatItemReference('Swarm #757262 按单跟进 (Item 134) run 140')
    expect(reference).toEqual({ itemNumber: 134, urlToken: '757262' })
    expect(parseBotTempChatItemReference('Swarm #757262 run 140')).toBeNull()
    expect(parseBotTempChatItemReference('(Item 134) follow-up')).toBeNull()
    expect(parseBotTempChatItemReference('Review #42 (Item 5)')).toBeNull()
    expect(parseBotTempChatItemReference('Swarm #757262 (Item 134)')).toBeNull()
    expect(parseBotTempChatItemReference('Swarm #757262 (Item 134) run 140')).toEqual({
      itemNumber: 134,
      urlToken: '757262'
    })
    expect(
      botTempChatReferenceMatches(
        { number: 134, urls: ['http://review.sun.kuro.com/reviews/757262'] },
        reference!
      )
    ).toBe(true)
    expect(
      botTempChatReferenceMatches(
        { number: 134, urls: ['http://review.sun.kuro.com/reviews/7572621'] },
        reference!
      )
    ).toBe(false)
    expect(
      botTempChatReferenceMatches(
        { number: 135, urls: ['http://review.sun.kuro.com/reviews/757262'] },
        reference!
      )
    ).toBe(false)
    expect(
      botTempChatReferenceMatches(
        { number: 134, urls: ['http://review.sun.kuro.com/build/757262'] },
        reference!
      )
    ).toBe(false)
    expect(
      botTempChatReferenceMatches(
        { number: 5, urls: ['http://review.sun.kuro.com/build/42'] },
        { itemNumber: 5, urlToken: '42' }
      )
    ).toBe(false)
    expect(
      botTempChatReferenceMatches(
        { number: 5, urls: ['http://review.sun.kuro.com/reviews/42'] },
        { itemNumber: 5, urlToken: '42' }
      )
    ).toBe(true)
  })
})

describe('bot-temp-chat-archive decisions', () => {
  it('archives a temp chat only when every linked item is terminal', () => {
    expect(
      decideBotTempChatArchive({
        items: [closed(100), closed(300, 'canceled')],
        excluded: false,
        blocked: false,
        reopened: false
      })
    ).toEqual({ kind: 'archive', closedAt: 300 })
    expect(
      decideBotTempChatArchive({
        items: [closed(100), open()],
        excluded: false,
        blocked: false,
        reopened: false
      })
    ).toEqual({ kind: 'keep' })
    expect(
      decideBotTempChatArchive({
        items: [],
        excluded: false,
        blocked: false,
        reopened: false
      })
    ).toEqual({ kind: 'keep' })
  })

  it('never archives permanent lanes or Home chats', () => {
    expect(
      decideBotTempChatArchive({
        items: [closed()],
        excluded: true,
        blocked: false,
        reopened: false
      })
    ).toEqual({ kind: 'keep' })
    expect(
      decideBotTempChatArchive({
        archive: archiveAt(50),
        items: [closed()],
        excluded: true,
        blocked: false,
        reopened: false
      })
    ).toEqual({ kind: 'restore', reason: 'not_temp' })
  })

  it('keeps a finished temp chat while live work, a wait, or an obligation blocks it', () => {
    expect(
      decideBotTempChatArchive({
        items: [closed()],
        excluded: false,
        blocked: true,
        reopened: false
      })
    ).toEqual({ kind: 'keep' })
  })

  it('is idempotent, restores archived work when an item reopens or a chat is reused', () => {
    const archive = archiveAt(500)
    expect(
      decideBotTempChatArchive({
        archive,
        items: [closed(100)],
        excluded: false,
        blocked: false,
        reopened: false
      })
    ).toEqual({ kind: 'keep' })
    expect(
      decideBotTempChatArchive({
        archive,
        items: [closed(100), open()],
        excluded: false,
        blocked: false,
        reopened: false
      })
    ).toEqual({ kind: 'restore', reason: 'items_reopened' })
    expect(
      decideBotTempChatArchive({
        archive,
        items: [closed(100)],
        excluded: false,
        blocked: false,
        reopened: true
      })
    ).toEqual({ kind: 'restore', reason: 'chat_reopened' })
  })

  it('keeps a manually restored chat restored until an item closes after the restore', () => {
    const restored = archiveAt(400, 500)
    expect(
      decideBotTempChatArchive({
        archive: restored,
        items: [closed(500)],
        excluded: false,
        blocked: false,
        reopened: false
      })
    ).toEqual({ kind: 'keep' })
    expect(
      decideBotTempChatArchive({
        archive: restored,
        items: [closed(600)],
        excluded: false,
        blocked: false,
        reopened: false
      })
    ).toEqual({ kind: 'archive', closedAt: 600 })
  })

  it('lists only active archived records for one bot', () => {
    const store = {
      archivedChats: [
        archiveAt(400),
        archiveAt(300, 400),
        { ...archiveAt(400), chatId: 'chat-other-bot', botId: 'bot-2' }
      ]
    }
    expect(botChatArchiveActive(archiveAt(400))).toBe(true)
    expect(botChatArchiveActive(archiveAt(400, 400))).toBe(false)
    expect(activeBotChatArchives(store, 'bot-1')).toEqual([{ chatId: 'chat-1', archivedAt: 400 }])
    expect(restoredBotChatArchives(store, 'bot-1')).toEqual([{ chatId: 'chat-1', restoredAt: 400 }])
  })

  it('puts archived ephemeral chats in their own group, never in active temp or lanes', () => {
    const lane: BotLaneView = {
      id: 'lane-1',
      botId: 'bot-1',
      homeOf: 'owner',
      slug: 'tools',
      name: 'Tools',
      purpose: 'Tools',
      charterRevision: 1,
      currentChatId: 'lane-chat',
      currentSessionId: 'lane-chat',
      state: 'active',
      sortOrder: 10,
      version: 1,
      createdAt: 1,
      updatedAt: 1,
      memberships: []
    }
    const chat = (chatId: string, archived = false): BotChatTreeChat => ({
      chatId,
      title: chatId,
      origin: 'side',
      live: 'idle',
      lastActiveAt: 1,
      unread: false,
      closed: true,
      ...(archived ? { archived: true as const, archivedAt: 100 } : {}),
      running: [],
      runningTotal: 0,
      finished: [],
      finishedTotal: 0,
      failedTotal: 0
    })
    const result = partitionBotChatsByLanes(
      [chat('lane-chat', true), chat('temp-active'), chat('temp-archived', true)],
      [lane]
    )
    expect(result.chatByLaneId.get('lane-1')?.chatId).toBe('lane-chat')
    expect(result.ephemeralChats.map((entry) => entry.chatId)).toEqual(['temp-active'])
    expect(result.archivedChats.map((entry) => entry.chatId)).toEqual(['temp-archived'])
  })

  it('keeps archived chats out of the main list while leaving them searchable', () => {
    const active: BotChatTreeChat = {
      chatId: 'temp-active',
      title: 'temp-active',
      origin: 'side',
      live: 'idle',
      lastActiveAt: 200,
      unread: false,
      closed: true,
      running: [],
      runningTotal: 0,
      finished: [],
      finishedTotal: 0,
      failedTotal: 0
    }
    const archived: BotChatTreeChat = {
      ...active,
      chatId: 'temp-archived',
      title: 'temp-archived',
      archived: true,
      archivedAt: 100
    }
    const chats = [active, archived]
    const listed = botChatListView(chats, { steps: 0, query: '', search: null })
    expect(listed.found.map((hit) => hit.chat.chatId)).toEqual(['temp-active'])
    expect(listed.older).toBe(0)
    const allArchivedShown = botChatListView(chats, {
      steps: 0,
      query: '',
      search: null,
      showArchived: true
    })
    expect(allArchivedShown.found.map((hit) => hit.chat.chatId)).toEqual([
      'temp-active',
      'temp-archived'
    ])
    expect(allArchivedShown.older).toBe(0)
    const searched = botChatListView(chats, {
      steps: 0,
      query: 'temp',
      search: {
        hits: [
          { chat: active, matches: null },
          { chat: archived, matches: null }
        ],
        more: 0,
        pending: false,
        failed: false
      }
    })
    expect(searched.found.map((hit) => hit.chat.chatId)).toEqual(['temp-active', 'temp-archived'])
  })
})
