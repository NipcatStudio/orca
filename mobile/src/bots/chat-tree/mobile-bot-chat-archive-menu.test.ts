import { describe, expect, it, vi } from 'vitest'
import type { BotChatTreeChat } from '../../../../src/shared/bots/chat-tree/bot-chat-tree'
import { MOBILE_RPC_METHOD_ROUTES } from '../../../../src/main/runtime/rpc/server/runtime-rpc-mobile-method-routing'
import { mergePhoneBotChatFinishedPages } from './mobile-bot-chat-pages'
import {
  mobileBotChatMenuActions,
  mobileBotChatMenuOffered,
  mobileBotRestoreAllowed,
  mobileBotRestoreSucceeded,
  restoreMobileBotChat
} from './mobile-bot-chat-archive-menu'

const chat = (archived: boolean): BotChatTreeChat => ({
  chatId: 'chat-1',
  title: 'Temp chat',
  origin: 'side',
  live: 'idle',
  lastActiveAt: 100,
  unread: false,
  closed: true,
  ...(archived ? { archived: true as const, archivedAt: 100 } : {}),
  running: [],
  runningTotal: 0,
  finished: [],
  finishedTotal: 0,
  failedTotal: 0
})

const translate = (key: string) => key

describe('mobile archived chat menu', () => {
  it('offers restore beside delete for an archived chat', () => {
    const onOpen = vi.fn()
    const onDelete = vi.fn()
    const onRestore = vi.fn()
    const actions = mobileBotChatMenuActions({
      chat: chat(true),
      onOpen,
      onDelete,
      onRestore,
      translate
    })
    expect(actions.map((action) => [action.kind, action.label])).toEqual([
      ['open', 'bots.chats.open'],
      ['restore', 'bots.chats.restore'],
      ['delete', 'bots.chats.delete']
    ])
    expect(mobileBotChatMenuOffered(actions)).toBe(true)
    actions.find((action) => action.kind === 'restore')!.onPress()
    actions.find((action) => action.kind === 'delete')!.onPress()
    expect(onRestore).toHaveBeenCalledTimes(1)
    expect(onDelete).toHaveBeenCalledWith(chat(true))
  })

  it('does not offer restore for an active chat and hides the menu with no actions', () => {
    const active = mobileBotChatMenuActions({
      chat: chat(false),
      onOpen: () => {},
      onDelete: () => {},
      onRestore: () => {},
      translate
    })
    expect(active.map((action) => action.kind)).toEqual(['open', 'delete'])
    const bare = mobileBotChatMenuActions({
      chat: chat(false),
      onOpen: () => {},
      translate
    })
    expect(mobileBotChatMenuOffered(bare)).toBe(false)
  })

  it('routes bots.chats.restore to the owning execution host for phones', () => {
    expect(MOBILE_RPC_METHOD_ROUTES.get('bots.chats.restore')).toBe('execution-host')
  })

  it('hides restore offline or on a shared bot page and rejects an unchanged restore answer', () => {
    expect(mobileBotRestoreAllowed({ online: true })).toBe(true)
    expect(mobileBotRestoreAllowed({ online: false })).toBe(false)
    expect(mobileBotRestoreAllowed({ online: true, shareViewer: true })).toBe(false)
    expect(mobileBotRestoreSucceeded({ restored: true })).toBe(true)
    expect(mobileBotRestoreSucceeded({ restored: false })).toBe(false)
  })

  it('sends bots.chats.restore with the chat and disconnect guard', async () => {
    const send = vi.fn(async () => ({ bot: 'Bot', chatId: 'chat-1', restored: true }))
    await expect(restoreMobileBotChat(send, 'bot-1', 'chat-1')).resolves.toEqual({
      bot: 'Bot',
      chatId: 'chat-1',
      restored: true
    })
    expect(send).toHaveBeenCalledWith(
      'bots.chats.restore',
      { botId: 'bot-1', chatId: 'chat-1' },
      30_000,
      { failWhenDisconnected: true }
    )
  })

  it('keeps first-page rows across a refresh and drops workers running again', () => {
    const worker = (key: string, at: number) => ({
      key,
      title: key,
      state: 'done' as const,
      startedAt: at - 1,
      settledAt: at
    })
    const firstPage = [worker('w2', 400), worker('w1', 300)]
    const paged = mergePhoneBotChatFinishedPages(
      firstPage,
      [],
      [worker('w3', 200), worker('w4', 100)],
      new Set()
    )
    expect(paged.map((entry) => entry.key)).toEqual(['w2', 'w1', 'w3', 'w4'])
    // A refresh drops the original first page; the saved rows keep it and filter w3 now running again.
    expect(
      mergePhoneBotChatFinishedPages([], paged, [worker('w2', 400)], new Set(['w3'])).map(
        (entry) => entry.key
      )
    ).toEqual(['w2', 'w1', 'w4'])
    expect(
      mergePhoneBotChatFinishedPages(
        paged,
        [],
        [worker('w5', 50), worker('w6', 40)],
        new Set(['w5'])
      ).map((entry) => entry.key)
    ).toEqual(['w2', 'w1', 'w3', 'w4', 'w6'])
  })
})
