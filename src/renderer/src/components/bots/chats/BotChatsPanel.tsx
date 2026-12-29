// A bot page's Chats tab: search (with a person filter on a shared bot) on top, then every chat as one folded row, its workers behind a chevron.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { MessageSquare } from 'lucide-react'
import { cn } from '@/lib/class-names'
import { Button } from '@/components/ui/button'
import { useTranslate } from '@/i18n/use-translate'
import { useBotHostDown, useBotHostOffline } from '@/lib/bot-host-views'
import { botRefKey, callBotRpc } from '@/lib/bot-hosts'
import { useSharedBotHosts } from '@/runtime/hosts/shared-bot-hosts/shared-bot-host-catalog'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import type { Bot } from '../../../../../shared/bot-types'
import {
  botChatListView,
  botChatMoreMatchesNote
} from '../../../../../shared/bots/chat-tree/bot-chat-tree-view'
import {
  createBotChatSearchHook,
  type BotChatSearchAsk
} from '../../../../../shared/bots/chats/use-bot-chat-search'
import type { BotChatSearchResult } from '../../../../../shared/bots/chats/bot-chat-search'
import { openBotLane, openBotSession } from './bot-session-open'
import { BotChatRows } from '../chat-tree/BotChatRows'
import { BotChatTreeGroup } from '../chat-tree/BotChatTreeGroup'
import {
  BotUsageLimitStopsContext,
  indexUsageLimitStops,
  useBotUsageLimitStops
} from '../core/use-bot-usage-limit-stops'
import { folderWorkspaceKey } from '../../../../../shared/workspace/identity/workspace-scope'
import { BotChatTreeWorkerRow } from '../chat-tree/BotChatTreeWorkerRow'
import { BotChatPaging } from '../chat-tree/BotChatRowControls'
import { useBotOwnChatTree } from '../chat-tree/use-bot-chat-tree'
import { useBotForWorkspace } from '@/lib/bots/workspaces/bot-workspace'
import { BotChatsToolbar } from '../BotChatsToolbar'
import { BotChatsSkeleton } from './BotChatsSkeleton'
import { botPersonPickName, useBotPeoplePick } from '../access/BotPersonPickItems'
import {
  botChatPickParam,
  botPersonPick,
  sameBotPersonPick,
  type BotChatPersonPick
} from '../../../../../shared/bots/chats/bot-chat-people'
import type { BotItem } from '#shared/bots/items/bot-items'
import { useBotChatsTabLanes } from '../use-bot-chats-tab-lanes'
import { BotLaneDialog, type BotLaneDialogMode } from '../BotLaneDialog'
import { ArchivedChatsSection, EphemeralChatsSection } from '../EphemeralChatsSection'
import { PinnedLanesSection } from '../PinnedLanesSection'
import { useBotItems } from '../items/list/use-bot-items'
import { useBotLanes } from '../use-bot-lanes'

const NO_ITEMS: readonly BotItem[] = []

const useBotChatSearch = createBotChatSearchHook({ useCallback, useEffect, useMemo, useState })

const NOTE = 'px-2 pt-1 text-2xs text-muted-foreground [overflow-wrap:anywhere]'
const HEADING = 'px-2 pt-2.5 pb-1 text-xs font-medium text-muted-foreground'

/** Why this bot's chats couldn't be listed. */
function ChatsReadNote({ retry }: { retry: () => void }): React.JSX.Element {
  const t = useTranslate()
  return (
    <p className={NOTE} role="status">
      {t('bots.chats.readFailed', "Couldn't read this bot's chats.")}{' '}
      <Button variant="link" size="inlineText" onClick={retry}>
        {t('bots.chats.searchRetry', 'Try again')}
      </Button>
    </p>
  )
}

export default function BotChatsPanel(): React.JSX.Element | null {
  const workspaceId = useAppStoreKey('activeWorktreeId')
  const hostId = useAppStoreKey('activeWorkspaceExecutionHostId') ?? undefined
  const bot = useBotForWorkspace(workspaceId, hostId)
  return bot ? (
    <BotChatsTab key={botRefKey(bot)} bot={bot} workspaceId={workspaceId ?? undefined} />
  ) : null
}

export function BotChatsTab({
  bot,
  workspaceId
}: {
  bot: Bot
  workspaceId?: string
}): React.JSX.Element {
  const t = useTranslate()
  const tree = useBotOwnChatTree(bot)
  const { lanes } = useBotLanes(bot)
  const items = useBotItems(bot, undefined, false).read?.items ?? NO_ITEMS
  const [laneDialog, setLaneDialog] = useState<BotLaneDialogMode | null>(null)
  // Its server is down: the last read shows with its actions off until it's back.
  const offline = useBotHostOffline(bot.hostId)
  const connecting = useBotHostDown(bot.hostId) === 'connecting'
  // The people the filter offers as this viewer sees them, the viewer first; null when unshared.
  const entries = useBotPeoplePick(bot)
  const [picked, setPick] = useState<BotChatPersonPick | null>(null)
  // The viewer's own chats until another pick; a person no longer shared with falls back to it.
  const pick = botPersonPick(entries, picked)
  const own = entries?.[0] !== undefined && sameBotPersonPick(pick, entries[0].pick)
  // An unshared bot has no people to pick: everything listed is the viewer's own.
  const viewingOwn = entries === null || own
  const pickName = entries && !own ? botPersonPickName(pick, entries) : null
  const { chats } = tree
  // Its home's chats and runs, and each listed worker's own workspace.
  const stopWorkspaces = useMemo(
    () => [
      folderWorkspaceKey(bot.folderWorkspaceId),
      ...new Set(
        chats.flatMap((chat) =>
          [...chat.running, ...chat.finished].flatMap((worker) =>
            worker.worktreeId ? [worker.worktreeId] : []
          )
        )
      )
    ],
    [bot.folderWorkspaceId, chats]
  )
  const stops = useBotUsageLimitStops(bot, stopWorkspaces)
  const stopIndex = useMemo(() => indexUsageLimitStops(stops), [stops])
  const [steps, setSteps] = useState(0)
  const [query, setQuery] = useState('')
  const searching = query.trim() !== ''
  const input = useRef<HTMLInputElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const previousScroll = useRef(0)
  const changeQuery = (text: string): void => {
    if (!searching) {
      previousScroll.current = scroller.current?.scrollTop ?? 0
    }
    if (scroller.current && text.trim() && text.trim() !== query.trim()) {
      scroller.current.scrollTop = 0
    }
    setQuery(text)
  }
  // The full list must mount again before the browser can restore its scroll position.
  useLayoutEffect(() => {
    if (!searching && scroller.current) {
      scroller.current.scrollTop = previousScroll.current
    }
  }, [searching])
  const clearSearch = (): void => {
    setQuery('')
    input.current?.focus({ preventScroll: true })
  }
  const clearLabel = t('bots.search.clear', 'Clear search')
  const home = bot.chatSessionId
  // The panel's own folds, apart from the sidebar's: every chat starts folded here.
  const [workers, setWorkers] = useState<ReadonlyMap<string, { open: boolean; limit: number }>>(
    () => new Map()
  )
  const fold = (chatId: string, open: boolean, limit: number): void =>
    setWorkers((current) => new Map(current).set(chatId, { open, limit }))
  const { hostId, id: botId } = bot
  // The host narrows to the pick before its limit, so a person's matches aren't crowded out. Its own
  // pick object: `pick` is handed on below, which keeps the compiler from memoizing `ask`.
  const person = botChatPickParam(botPersonPick(entries, picked))
  const ask = useCallback<BotChatSearchAsk>(
    (text) =>
      callBotRpc<BotChatSearchResult>({ hostId }, 'bots.chats.search', {
        botId,
        query: text,
        ...(person === undefined ? {} : { person })
      }).catch((error: unknown) => {
        console.error('Failed to search bot chats:', error)
        throw error
      }),
    [hostId, botId, person]
  )
  const search = useBotChatSearch(ask, chats, query)
  const heldSends = useSharedBotHosts().flatMap((host) => host.held)
  const held = ({ chatId }: { chatId: string }): boolean =>
    heldSends.some((send) => send.sessionId === chatId && send.state !== 'delivered')
  const { found, older, lastStep, onlyHome, noMatch, searchFailed, moreMatches, noneFromPick } =
    botChatListView(chats, { steps, query, search, pick, held })
  const searchLabel = own
    ? t('bots.chats.searchOwn', 'Search your chats')
    : pickName
      ? t('bots.chats.searchPerson', "Search {{name}}'s chats", { name: pickName })
      : t('bots.chats.search', 'Search chats and workers')

  const {
    activeLanes,
    hasLanes,
    scopedEphemeral,
    scopedArchived,
    scopedRetired,
    ephemeralView,
    laneSlugByChat,
    clearable
  } = useBotChatsTabLanes({ chats, lanes, pick, steps, viewingOwn })
  // A search lists the chats it found by their own words, then the workers it found by title.
  const chatHits = found.filter((hit) => hit.matches === null)
  const workerHits = found.flatMap(({ chat, matches }) =>
    matches
      ? [...chat.running, ...chat.finished]
          .filter((worker) => matches.has(worker.key))
          .map((worker) => ({ chat, worker }))
      : []
  )
  return (
    <BotUsageLimitStopsContext.Provider value={stopIndex}>
      <div
        tabIndex={-1}
        className="@container flex min-h-0 min-w-0 flex-1 flex-col pt-2.5 outline-none"
      >
        {/* Outside the fieldset, so its settings open offline too and say what's unavailable. */}
        <BotChatsToolbar
          bot={bot}
          workspaceId={workspaceId}
          offline={offline}
          onNewLane={() => setLaneDialog({ kind: 'create' })}
          input={input}
          query={query}
          changeQuery={changeQuery}
          clearSearch={clearSearch}
          pending={search?.pending ?? false}
          searchLabel={searchLabel}
          entries={entries}
          pick={pick}
          onPick={(next) => {
            if (!sameBotPersonPick(next, pick)) {
              previousScroll.current = 0
              if (scroller.current) {
                scroller.current.scrollTop = 0
              }
              setPick(next)
              setSteps(0)
            }
          }}
        />
        <div
          ref={scroller}
          className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto px-2 pt-0.5 pb-3"
        >
          <fieldset disabled={offline} aria-busy={search?.pending} className="contents">
            {!searching && chats.length === 0 && tree.state !== 'ready' ? (
              // A host still connecting has nothing to say yet: its chats are loading, not unreadable.
              tree.state === 'loading' || connecting ? (
                <BotChatsSkeleton />
              ) : (
                <ChatsReadNote retry={tree.retry} />
              )
            ) : null}
            {!searching && chats.length > 0 && tree.refreshFailed && !offline ? (
              <ChatsReadNote retry={tree.retry} />
            ) : null}
            {searching && chatHits.length > 0 ? (
              <div className={HEADING}>{t('bots.chats.title', 'Chats')}</div>
            ) : null}
            {!searching && hasLanes ? (
              <>
                <PinnedLanesSection
                  bot={bot}
                  workspaceId={workspaceId}
                  lanes={activeLanes}
                  chats={chats}
                  items={items}
                  offline={offline}
                  onNewLane={() => setLaneDialog({ kind: 'create' })}
                  onEditLane={(lane) => setLaneDialog({ kind: 'edit', lane })}
                />
                <EphemeralChatsSection
                  bot={bot}
                  workspaceId={workspaceId}
                  chats={ephemeralView.found.map((hit) => hit.chat)}
                  totalCount={scopedEphemeral.length}
                  clearable={clearable}
                  offline={offline}
                  retiredChats={scopedRetired}
                  older={ephemeralView.older}
                  steps={steps}
                  onStep={setSteps}
                  hidePerson={!entries || pick.kind !== 'everyone'}
                  workers={workers}
                  onFold={fold}
                  loadMore={tree.loadMore}
                  onPromoteToLane={(chat) => setLaneDialog({ kind: 'promote', chat })}
                  noneFromPick={
                    ephemeralView.noneFromPick &&
                    scopedArchived.length === 0 &&
                    scopedRetired.length === 0
                  }
                  pickName={pickName}
                  showEmptyHint={
                    tree.state === 'ready' &&
                    scopedEphemeral.length === 0 &&
                    scopedArchived.length === 0 &&
                    scopedRetired.length === 0 &&
                    !ephemeralView.noneFromPick
                  }
                />
                <ArchivedChatsSection
                  bot={bot}
                  workspaceId={workspaceId}
                  archivedChats={scopedArchived}
                  hidePerson={!entries || pick.kind !== 'everyone'}
                  workers={workers}
                  onFold={fold}
                  loadMore={tree.loadMore}
                />
              </>
            ) : (
              <>
                {noneFromPick && tree.state === 'ready' ? (
                  <p className={NOTE}>
                    {pickName
                      ? t('bots.chats.noneFromPerson', 'No chats from {{name}}.', {
                          name: pickName
                        })
                      : t('bots.chats.noneFromYou', 'No chats from you.')}
                  </p>
                ) : null}
                <BotChatRows
                  hits={chatHits}
                  renderChat={(chat, underNewerRun) => (
                    <BotChatTreeGroup
                      bot={bot}
                      workspaceId={workspaceId}
                      chat={chat}
                      hidePerson={!entries || pick.kind !== 'everyone'}
                      laneSlug={laneSlugByChat.get(chat.chatId) ?? null}
                      unfolded={searching ? null : (workers.get(chat.chatId)?.open ?? false)}
                      limit={workers.get(chat.chatId)?.limit}
                      onFold={(open, limit) => fold(chat.chatId, open, limit)}
                      loadMore={tree.loadMore}
                      underNewerRun={underNewerRun}
                      onPromoteToLane={
                        activeLanes.length > 0
                          ? (target) => setLaneDialog({ kind: 'promote', chat: target })
                          : undefined
                      }
                    />
                  )}
                />
                {!searching ? (
                  <ArchivedChatsSection
                    bot={bot}
                    workspaceId={workspaceId}
                    archivedChats={scopedArchived}
                    hidePerson={!entries || pick.kind !== 'everyone'}
                    workers={workers}
                    onFold={fold}
                    loadMore={tree.loadMore}
                  />
                ) : null}
              </>
            )}
            {workerHits.length > 0 ? (
              <>
                <div className={HEADING}>{t('bots.chats.workers', 'Workers')}</div>
                {workerHits.map(({ chat, worker }) => (
                  <BotChatTreeWorkerRow
                    key={`${chat.chatId}:${worker.key}`}
                    bot={bot}
                    worker={worker}
                    chat={chat.title || t('bots.chats.untitled', 'New chat')}
                    showChat
                  />
                ))}
              </>
            ) : null}
            {noMatch ? (
              <p className={NOTE} role="status">
                {t('bots.chats.noMatch', 'No chats or workers match.')}{' '}
                <Button variant="link" size="inlineText" onClick={clearSearch}>
                  {clearLabel}
                </Button>
              </p>
            ) : null}
            {searchFailed ? (
              <p className={NOTE}>
                {t('bots.chats.searchFailed', "Couldn't search this bot's chats.")}{' '}
                <Button variant="link" size="inlineText" onClick={search?.retry}>
                  {t('bots.chats.searchRetry', 'Try again')}
                </Button>
              </p>
            ) : null}
            {moreMatches > 0 ? (
              <p className={NOTE}>{botChatMoreMatchesNote(t, moreMatches)}</p>
            ) : null}
            {!searching &&
            !hasLanes &&
            !noneFromPick &&
            tree.state === 'ready' &&
            (onlyHome || chats.length === 0) ? (
              <div className={cn(NOTE, onlyHome && 'pl-8')}>
                <p>
                  {t(
                    'bots.chats.emptyHint',
                    'New chats, automation runs, and their workers will appear here.'
                  )}
                </p>
                {!onlyHome && home && !offline && !bot.paused ? (
                  <Button
                    size="xs"
                    variant="outline"
                    className="mt-2 max-w-full"
                    onClick={() => openBotSession(bot, home)}
                  >
                    <MessageSquare />
                    <span className="truncate">
                      {t('bots.items.empty.openHome', 'Open Home Chat')}
                    </span>
                  </Button>
                ) : null}
              </div>
            ) : null}
            {!hasLanes ? (
              <BotChatPaging
                more={
                  older > 0
                    ? [
                        {
                          label: lastStep
                            ? t('bots.chats.older', 'Show {{count}} older', { count: older })
                            : t('bots.chats.olderStep', 'Show 8 more · {{count}} older', {
                                count: older
                              }),
                          onClick: () => setSteps(steps + 1)
                        }
                      ]
                    : []
                }
                onFewer={!searching && steps > 0 ? () => setSteps(0) : null}
                className="px-2 py-1 text-xs"
              />
            ) : null}
          </fieldset>
        </div>
      </div>
      {laneDialog ? (
        <BotLaneDialog
          bot={bot}
          mode={laneDialog}
          onClose={() => setLaneDialog(null)}
          onCreated={(created) => {
            if (laneDialog.kind === 'create') {
              void openBotLane(bot, created.id, { workspaceId })
            }
          }}
        />
      ) : null}
    </BotUsageLimitStopsContext.Provider>
  )
}
