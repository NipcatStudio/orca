import { createElement } from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { describe, expect, it, vi } from 'vitest'
import type { BotChatTreeChat } from '../../../../src/shared/bots/chat-tree/bot-chat-tree'
import {
  createFakeRpcClient,
  rpcSuccess,
  type FakeRpcClient
} from '../../mobile-web-shell/test-support/bridge-host-test-fakes'
import { usePhoneBotChatTree, type PhoneBotChatTree } from './use-phone-bot-chat-tree'
import { MOBILE_RPC_METHOD_ROUTES } from '../../../../src/main/runtime/rpc/server/runtime-rpc-mobile-method-routing'
import {
  mergePhoneBotChatFinishedPages,
  phoneBotChatPageAfter,
  rememberPhoneBotChatFinishedScreen,
  rememberPhoneBotChatLoadedPage
} from './mobile-bot-chat-pages'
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

const pageWorker = (key: string, at: number) => ({
  key,
  title: key,
  state: 'done' as const,
  startedAt: at - 1,
  settledAt: at
})

const pageTree = (finished: ReturnType<typeof pageWorker>[]) => ({
  chats: [
    {
      chatId: 'chat-1',
      title: 'Temp chat',
      origin: 'side' as const,
      live: 'idle' as const,
      lastActiveAt: 1_000,
      unread: false,
      closed: true,
      running: [],
      runningTotal: 0,
      finished,
      finishedTotal: finished.length,
      failedTotal: 0
    }
  ],
  workspaceChats: {}
})

function wireChatTree(client: FakeRpcClient) {
  const requests: Record<string, unknown>[] = []
  const trees: ReturnType<typeof pageTree>[] = []
  const pages: ReturnType<typeof pageTree>[] = []
  const baseRequest = client.sendRequest.bind(client)
  client.sendRequest = (method, params, options) => {
    const promise = baseRequest(method, params, options)
    const pending = client.requests.at(-1)
    if (method === 'bots.chatTree') {
      const typed = params as Record<string, unknown>
      requests.push(typed)
      const answer =
        typeof typed.chatId === 'string' ? pages.shift() : (trees.shift() ?? pageTree([]))
      pending?.resolve(rpcSuccess(`rpc-${client.requests.length}`, answer))
    } else {
      pending?.resolve(rpcSuccess(`rpc-${client.requests.length}`, {}))
    }
    return promise
  }
  return {
    requests,
    pushTree: (tree: ReturnType<typeof pageTree>) => trees.push(tree),
    pushPage: (page: ReturnType<typeof pageTree>) => pages.push(page)
  }
}

async function flushHook(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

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
  it('accumulates refreshed first screens so sequential refreshes keep w11 and an empty page keeps rows', () => {
    const worker = (key: string, at: number) => ({
      key,
      title: key,
      state: 'done' as const,
      startedAt: at - 1,
      settledAt: at
    })
    let page = rememberPhoneBotChatFinishedScreen(undefined, [
      worker('w10', 1000),
      worker('w9', 900)
    ])
    page = rememberPhoneBotChatLoadedPage(page, [
      worker('w8', 800),
      worker('w7', 700),
      worker('w6', 600),
      worker('w5', 500),
      worker('w4', 400),
      worker('w3', 300),
      worker('w2', 200),
      worker('w1', 100)
    ])
    expect(page.workers.map((entry) => entry.key)).toEqual([
      'w10',
      'w9',
      'w8',
      'w7',
      'w6',
      'w5',
      'w4',
      'w3',
      'w2',
      'w1'
    ])
    page = rememberPhoneBotChatFinishedScreen(page, [worker('w11', 1100), worker('w10', 1000)])
    page = rememberPhoneBotChatFinishedScreen(page, [worker('w12', 1200), worker('w11', 1100)])
    page = rememberPhoneBotChatFinishedScreen(page, [worker('w13', 1300), worker('w12', 1200)])
    expect(page.workers.map((entry) => entry.key)).toEqual([
      'w13',
      'w12',
      'w11',
      'w10',
      'w9',
      'w8',
      'w7',
      'w6',
      'w5',
      'w4',
      'w3',
      'w2',
      'w1'
    ])
    const atEnd = rememberPhoneBotChatLoadedPage(page, [])
    expect(atEnd.workers.map((entry) => entry.key)).toEqual(page.workers.map((entry) => entry.key))
  })

  it('resets a broken page cursor when a refresh jumps ahead of the cached rows', () => {
    const worker = (key: string, at: number) => ({
      key,
      title: key,
      state: 'done' as const,
      startedAt: at - 1,
      settledAt: at
    })
    let page = rememberPhoneBotChatFinishedScreen(undefined, [
      worker('w10', 1000),
      worker('w9', 900)
    ])
    page = rememberPhoneBotChatLoadedPage(page, [
      worker('w8', 800),
      worker('w7', 700),
      worker('w6', 600),
      worker('w5', 500),
      worker('w4', 400),
      worker('w3', 300),
      worker('w2', 200),
      worker('w1', 100)
    ])
    page = rememberPhoneBotChatFinishedScreen(page, [worker('w13', 1300), worker('w12', 1200)])
    expect(page.workers.map((entry) => entry.key)).toEqual([
      'w13',
      'w12',
      'w10',
      'w9',
      'w8',
      'w7',
      'w6',
      'w5',
      'w4',
      'w3',
      'w2',
      'w1'
    ])
    const shown = page.workers
    expect(phoneBotChatPageAfter(page, shown)).toBeUndefined()
    page = rememberPhoneBotChatLoadedPage(page, [
      worker('w13', 1300),
      worker('w12', 1200),
      worker('w11', 1100),
      worker('w10', 1000)
    ])
    expect(page.workers.map((entry) => entry.key)).toEqual([
      'w13',
      'w12',
      'w11',
      'w10',
      'w9',
      'w8',
      'w7',
      'w6',
      'w5',
      'w4',
      'w3',
      'w2',
      'w1'
    ])
    expect(phoneBotChatPageAfter(page, page.workers)?.key).toBe('w1')
  })
  it('continues across a gap wider than a host page until the cached rows are reached', () => {
    const rows = (from: number, to: number) =>
      Array.from({ length: from - to + 1 }, (_, i) => pageWorker(`w${from - i}`, from - i))
    let page = rememberPhoneBotChatFinishedScreen(undefined, rows(10, 9))
    page = rememberPhoneBotChatLoadedPage(page, rows(8, 1))
    page = rememberPhoneBotChatFinishedScreen(page, rows(20, 19))
    page = rememberPhoneBotChatLoadedPage(page, rows(20, 13))
    page = rememberPhoneBotChatFinishedScreen(page, rows(21, 20))
    expect(phoneBotChatPageAfter(page, page.workers)?.key).toBe('w13')
    page = rememberPhoneBotChatLoadedPage(page, rows(12, 5))
    expect(page.workers.slice(8, 12).map((worker) => worker.key)).toEqual([
      'w13',
      'w12',
      'w11',
      'w10'
    ])
    expect(phoneBotChatPageAfter(page, page.workers)?.key).toBe('w1')
  })

  it('does not let a late page clear a newer reset', () => {
    const screen = (n: number) => [pageWorker(`w${n}`, n), pageWorker(`w${n - 1}`, n - 1)]
    const old = rememberPhoneBotChatFinishedScreen(undefined, screen(10))
    const pending = rememberPhoneBotChatFinishedScreen(old, screen(15))
    const refreshed = rememberPhoneBotChatFinishedScreen(pending, screen(20))
    const page = rememberPhoneBotChatLoadedPage(refreshed, screen(15), pending)
    expect(phoneBotChatPageAfter(page, page.workers)).toBeUndefined()
    expect(page.workers[0]?.key).toBe('w20')
  })

  it('keeps refreshed first-page rows in the phone chat tree hook across reads', async () => {
    const client = createFakeRpcClient({ getLastConnectedAt: () => 1, getGeneration: () => 1 })
    const wire = wireChatTree(client)
    let latest: PhoneBotChatTree | null = null
    function Probe({ reads }: { reads: number }) {
      latest = usePhoneBotChatTree({ client, botId: 'bot-1', showing: true, reads })
      return null
    }
    wire.pushTree(pageTree([pageWorker('w10', 1000), pageWorker('w9', 900)]))
    let renderer!: ReactTestRenderer
    act(() => {
      renderer = create(createElement(Probe, { reads: 0 }))
    })
    await flushHook()
    expect(latest?.kind).toBe('tree')
    if (!latest || latest.kind !== 'tree') {
      throw new Error('tree missing')
    }
    wire.pushPage(
      pageTree([
        pageWorker('w8', 800),
        pageWorker('w7', 700),
        pageWorker('w6', 600),
        pageWorker('w5', 500),
        pageWorker('w4', 400),
        pageWorker('w3', 300),
        pageWorker('w2', 200),
        pageWorker('w1', 100)
      ])
    )
    latest.loadMore('chat-1')
    await flushHook()
    expect(wire.requests.at(-1)?.finishedAfter).toEqual({ at: 900, key: 'w9' })
    expect(latest.chats[0]?.finished.map((entry) => entry.key)).toEqual([
      'w10',
      'w9',
      'w8',
      'w7',
      'w6',
      'w5',
      'w4',
      'w3',
      'w2',
      'w1'
    ])
    let reads = 0
    for (const [newest, second] of [
      ['w11', 'w10'],
      ['w12', 'w11'],
      ['w13', 'w12']
    ] as const) {
      reads += 1
      wire.pushTree(
        pageTree([
          pageWorker(newest, Number(newest.slice(1)) * 100),
          pageWorker(second, Number(second.slice(1)) * 100)
        ])
      )
      act(() => {
        renderer.update(createElement(Probe, { reads }))
      })
      await flushHook()
      expect(latest.kind).toBe('tree')
      if (latest.kind === 'tree') {
        expect(latest.chats[0]?.finished.map((entry) => entry.key)).toEqual(
          Array.from({ length: 10 + reads }, (_, index) => `w${10 + reads - index}`)
        )
      }
    }
    act(() => renderer.unmount())
  })
  it('resets the phone chat tree page cursor when a refresh skips cached rows', async () => {
    const client = createFakeRpcClient({ getLastConnectedAt: () => 1, getGeneration: () => 1 })
    const wire = wireChatTree(client)
    let latest: PhoneBotChatTree | null = null
    function Probe({ reads }: { reads: number }) {
      latest = usePhoneBotChatTree({ client, botId: 'bot-1', showing: true, reads })
      return null
    }
    wire.pushTree(pageTree([pageWorker('w10', 1000), pageWorker('w9', 900)]))
    let renderer!: ReactTestRenderer
    act(() => {
      renderer = create(createElement(Probe, { reads: 0 }))
    })
    await flushHook()
    wire.pushPage(
      pageTree([
        pageWorker('w8', 800),
        pageWorker('w7', 700),
        pageWorker('w6', 600),
        pageWorker('w5', 500),
        pageWorker('w4', 400),
        pageWorker('w3', 300),
        pageWorker('w2', 200),
        pageWorker('w1', 100)
      ])
    )
    if (!latest || latest.kind !== 'tree') {
      throw new Error('tree missing')
    }
    latest.loadMore('chat-1')
    await flushHook()
    wire.pushTree(pageTree([pageWorker('w13', 1300), pageWorker('w12', 1200)]))
    act(() => {
      renderer.update(createElement(Probe, { reads: 1 }))
    })
    await flushHook()
    expect(latest.kind).toBe('tree')
    if (latest.kind !== 'tree') {
      throw new Error('tree missing')
    }
    expect(latest.chats[0]?.finished.map((entry) => entry.key)).toEqual([
      'w13',
      'w12',
      'w10',
      'w9',
      'w8',
      'w7',
      'w6',
      'w5',
      'w4',
      'w3',
      'w2',
      'w1'
    ])
    wire.pushPage(
      pageTree([
        pageWorker('w13', 1300),
        pageWorker('w12', 1200),
        pageWorker('w11', 1100),
        pageWorker('w10', 1000)
      ])
    )
    latest.loadMore('chat-1')
    await flushHook()
    expect(wire.requests.at(-1)).not.toHaveProperty('finishedAfter')
    expect(latest.chats[0]?.finished.map((entry) => entry.key)).toEqual([
      'w13',
      'w12',
      'w11',
      'w10',
      'w9',
      'w8',
      'w7',
      'w6',
      'w5',
      'w4',
      'w3',
      'w2',
      'w1'
    ])
    act(() => renderer.unmount())
  })
})
