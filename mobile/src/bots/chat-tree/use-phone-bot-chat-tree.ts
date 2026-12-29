import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as z from 'zod'
import {
  orderBotChats,
  type BotChatTreeChat,
  type BotChatTreeRead
} from '../../../../src/shared/bots/chat-tree/bot-chat-tree'
import { botChatTreeCursor } from '../../../../src/shared/bots/chat-tree/bot-chat-tree-model'
import {
  BotChatSearchResultSchema,
  BotChatTreeReadSchema
} from '../../../../src/shared/bots/chat-tree/bot-chat-tree-schema'
import type { BotChatSearchAsk } from '../../../../src/shared/bots/chats/use-bot-chat-search'
import { readHostMethodReply } from '../../host-screen/sidebar-feed/host-sidebar-feed-operations'
import type { RpcClient } from '../../transport/rpc/rpc-client-contract'
import { bindDeferredRpcOperation, defineRpcOperation } from '../../transport/rpc/rpc-operation'
import { rpcResultVariant } from '../../transport/rpc/rpc-operation-result-reader'
import {
  mergePhoneBotChatFinishedPages,
  phoneBotChatPageAfter,
  rememberPhoneBotChatFinishedScreen,
  rememberPhoneBotChatLoadedPage,
  type PhoneBotChatPage
} from './mobile-bot-chat-pages'

const botChatSearchRead = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'bots.chat-search-or-skip',
    method: 'bots.chats.search',
    acceptance: 'success-result-or-skip',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('bot-chat-search', z.unknown().pipe(BotChatSearchResultSchema))
  })
)

export const botChatTreeRead = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'bots.chat-tree-or-skip',
    method: 'bots.chatTree',
    acceptance: 'success-result-or-skip',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('bot-chat-tree', z.unknown().pipe(BotChatTreeReadSchema))
  })
)

export type PhoneBotChatTree = {
  currentReads: number | null
  refreshFailed: boolean
  retry: () => void
} &
  /** Not answered yet: Activity shows a spinner. */
  (
    | { kind: 'loading' }
    /** The first read failed: Activity says so, with Retry. */
    | { kind: 'failed' }
    | {
        kind: 'tree'
        chats: BotChatTreeChat[]
        loadMore: (chatId: string) => void
        /** Asks the host to search every chat and worker. */
        search: BotChatSearchAsk
      }
  )

/** The bot's chats with their workers from the host the route reaches (a paired server's too);
 *  re-read with the route's other reads while `showing`. */
export function usePhoneBotChatTree({
  client,
  botId,
  showing,
  reads
}: {
  client: RpcClient | null
  botId: string
  showing: boolean
  /** The route's read count: each botsChanged, reconnect or foreground read reads this too. */
  reads: number
}): PhoneBotChatTree {
  // `tree: undefined` until the host answers; null when its first read failed.
  const [read, setRead] = useState<{
    botId: string
    tree: BotChatTreeRead | null | undefined
    client: RpcClient | null
    reads: number
    attempt: number
    failed: boolean
  }>({
    botId,
    tree: undefined,
    client: null,
    reads: -1,
    attempt: -1,
    failed: false
  })
  // Finished workers seen across refreshes and pages, by chat.
  const [pages, setPages] = useState<{
    botId: string
    byChat: Record<string, PhoneBotChatPage>
  }>({ botId, byChat: {} })
  const loading = useRef(new Set<string>())
  const [attempt, setAttempt] = useState(0)
  // Retry shows the spinner again until the host answers.
  const retry = useCallback(() => {
    setRead((shown) => (shown.tree === null ? { ...shown, tree: undefined } : shown))
    setAttempt((count) => count + 1)
  }, [])

  useEffect(() => {
    if (!showing || !client) {
      return
    }
    let current = true
    // A failed read keeps what shows; a first one that fails says so.
    const settleFailed = () =>
      setRead((shown) =>
        shown.botId === botId && shown.tree
          ? { ...shown, failed: true }
          : { botId, tree: null, client, reads, attempt, failed: true }
      )
    void botChatTreeRead
      .request(client, { botId })
      .then((reply) => {
        const answer = readHostMethodReply(reply, botChatTreeRead.interpret)
        if (!current) {
          return
        }
        if (answer.kind === 'answered') {
          const nextTree = answer.value
          setRead({ botId, tree: nextTree, client, reads, attempt, failed: false })
          setPages((current) => {
            const sameBot = current.botId === botId
            const base = sameBot ? current.byChat : {}
            const next = { ...base }
            let changed = !sameBot
            for (const chat of nextTree.chats) {
              if (chat.finished.length === 0) {
                continue
              }
              next[chat.chatId] = rememberPhoneBotChatFinishedScreen(
                base[chat.chatId],
                chat.finished
              )
              changed = true
            }
            return changed ? { botId, byChat: next } : current
          })
        } else {
          settleFailed()
        }
      })
      .catch(() => {
        if (current) {
          settleFailed()
        }
      })
    return () => {
      current = false
    }
  }, [client, botId, showing, reads, attempt])

  const tree = read.botId === botId ? read.tree : undefined
  const byChat = pages.botId === botId ? pages.byChat : null
  const chats = useMemo(
    () =>
      tree
        ? orderBotChats(
            tree.chats.map((chat) => {
              const page = byChat?.[chat.chatId]
              if (!page) {
                return chat
              }
              const runningKeys = new Set(chat.running.map((worker) => worker.key))
              return {
                ...chat,
                finished: mergePhoneBotChatFinishedPages(
                  [],
                  page.workers,
                  chat.finished,
                  runningKeys
                )
              }
            })
          )
        : null,
    [tree, byChat]
  )

  const loadMore = useCallback(
    (chatId: string) => {
      if (!client || !chats || loading.current.has(chatId)) {
        return
      }
      const chat = chats.find((entry) => entry.chatId === chatId)
      const shown = chat?.finished ?? []
      const pageState = pages.botId === botId ? pages.byChat[chatId] : undefined
      const last = phoneBotChatPageAfter(pageState, shown)
      loading.current.add(chatId)
      void botChatTreeRead
        .request(client, {
          botId,
          chatId,
          ...(last ? { finishedAfter: botChatTreeCursor(last) } : {})
        })
        .then((reply) => {
          const answer = readHostMethodReply(reply, botChatTreeRead.interpret)
          const page = answer.kind === 'answered' ? answer.value.chats[0] : undefined
          if (!page) {
            return
          }
          setPages((current) => {
            if (current.botId !== botId) {
              return current
            }
            const base = current.byChat
            return {
              botId,
              byChat: {
                ...base,
                [chatId]: rememberPhoneBotChatLoadedPage(
                  base[chatId],
                  page.finished,
                  pageState ?? null
                )
              }
            }
          })
        })
        .catch(() => {})
        .finally(() => loading.current.delete(chatId))
    },
    [client, botId, chats, pages]
  )

  const search = useCallback<BotChatSearchAsk>(
    async (query) => {
      if (!client) {
        throw new Error('not_connected')
      }
      const answer = readHostMethodReply(
        await botChatSearchRead.request(client, { botId, query }),
        botChatSearchRead.interpret
      )
      if (answer.kind === 'answered') {
        return answer.value
      }
      throw new Error('search_failed')
    },
    [client, botId]
  )

  const currentReads =
    read.botId === botId &&
    read.client === client &&
    !read.failed &&
    read.attempt === attempt &&
    tree
      ? read.reads
      : null
  const status = { currentReads, refreshFailed: read.botId === botId && read.failed, retry }
  if (chats) {
    return { kind: 'tree', chats, loadMore, search, ...status }
  }
  return tree === undefined ? { kind: 'loading', ...status } : { kind: 'failed', ...status }
}
