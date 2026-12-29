import { useCallback, useMemo, useState } from 'react'
import { CircleX, House } from 'lucide-react'
import { AttachedWorktreeCards } from '@/components/sidebar/AttachedWorktreeCards'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { appStoreActions } from '@/store/actions'
import type { Bot } from '#shared/bot-types'
import { botChatFoldKey, type BotChatTreeChat } from '#shared/bots/chat-tree/bot-chat-tree'
import type { BotItem } from '#shared/bots/items/bot-items'
import {
  laneWorkersByAffiliation,
  partitionBotChatsByLanes,
  summarizeLaneItemStatus
} from '#shared/bots/bot-lane-chat-membership'
import type { BotLaneView } from '#shared/bots/bot-lanes'
import type { Worktree } from '#shared/worktree/types'
import { BotChatRowEnd, useBotChatPress } from './chat-tree/BotChatRowControls'
import { BotLaneDialog, type BotLaneDialogMode } from './BotLaneDialog'
import { BotLaneContextMenu, BotLaneMoreButton } from './BotLaneRowMenu'
import { openBotLane } from './chats/bot-session-open'
import { BotLaneIcon } from './bot-lane-icon'
import { BotItemStatusIcon } from './items/status/BotItemStatusIcon'
import { useBotItems } from './items/list/use-bot-items'
import { useBotLanes } from './use-bot-lanes'
import type { BotWorkerLines } from './work/use-bot-worker-lines'

const NO_ITEMS: readonly BotItem[] = []

export function useBotSidebarLanes(
  bot: Bot,
  chats: readonly BotChatTreeChat[],
  workspaceChats: Readonly<Record<string, string>>
) {
  const { lanes } = useBotLanes(bot, false)
  const items = useBotItems(bot, undefined, false).read?.items ?? NO_ITEMS
  const [dialogMode, setDialogMode] = useState<BotLaneDialogMode | null>(null)
  const partitioned = useMemo(() => partitionBotChatsByLanes(chats, lanes), [chats, lanes])
  const pinnedWorktreeIds = useMemo(() => {
    const ids = new Set<string>()
    const chatIds = new Set<string>()
    for (const lane of partitioned.activeLanes) {
      if (lane.currentChatId) {
        chatIds.add(lane.currentChatId)
      }
      if (lane.currentSessionId) {
        chatIds.add(lane.currentSessionId)
      }
      const workers = laneWorkersByAffiliation(lane, chats, items)
      for (const worker of [...workers.running, ...workers.finished]) {
        if (worker.worktreeId) {
          ids.add(worker.worktreeId)
        }
      }
    }
    for (const [worktreeId, chatId] of Object.entries(workspaceChats)) {
      if (chatIds.has(chatId)) {
        ids.add(worktreeId)
      }
    }
    return ids
  }, [partitioned.activeLanes, chats, items, workspaceChats])
  const closeDialog = useCallback(() => setDialogMode(null), [])
  const editLane = useCallback((lane: BotLaneView) => setDialogMode({ kind: 'edit', lane }), [])
  const promoteChat = useCallback(
    (chat: BotChatTreeChat) => setDialogMode({ kind: 'promote', chat }),
    []
  )
  return {
    activeLanes: partitioned.activeLanes,
    ephemeralChats: partitioned.ephemeralChats,
    archivedChats: partitioned.archivedChats,
    items,
    pinnedWorktreeIds,
    dialogMode,
    closeDialog,
    editLane,
    promoteChat
  }
}

export function BotSidebarPinnedLanes({
  frontId,
  bot,
  lanes,
  chats,
  items,
  workspaces,
  workspaceChats,
  lineageChildrenByParentIdentity,
  workerLines,
  onOpen,
  dialogMode,
  onCloseDialog,
  onEditLane
}: {
  frontId?: string
  bot: Bot
  lanes: readonly BotLaneView[]
  chats: readonly BotChatTreeChat[]
  items: readonly BotItem[]
  workspaces: readonly Worktree[]
  workspaceChats: Readonly<Record<string, string>>
  lineageChildrenByParentIdentity: ReadonlyMap<string, Worktree[]>
  workerLines: BotWorkerLines
  onOpen: () => void
  dialogMode: BotLaneDialogMode | null
  onCloseDialog: () => void
  onEditLane: (lane: BotLaneView) => void
}): React.JSX.Element {
  return (
    <>
      {lanes.map((lane) => (
        <SidebarPinnedLaneRow
          key={lane.id}
          bot={bot}
          lane={lane}
          active={frontId === (lane.currentSessionId ?? lane.currentChatId)}
          chats={chats}
          items={items}
          workspaces={workspaces}
          workspaceChats={workspaceChats}
          lineageChildrenByParentIdentity={lineageChildrenByParentIdentity}
          workerLines={workerLines}
          onOpen={onOpen}
          onEdit={() => onEditLane(lane)}
        />
      ))}
      {dialogMode ? <BotLaneDialog bot={bot} mode={dialogMode} onClose={onCloseDialog} /> : null}
    </>
  )
}

function SidebarPinnedLaneRow({
  bot,
  lane,
  active,
  chats,
  items,
  workspaces,
  workspaceChats,
  lineageChildrenByParentIdentity,
  workerLines,
  onOpen,
  onEdit
}: {
  bot: Bot
  lane: BotLaneView
  active: boolean
  chats: readonly BotChatTreeChat[]
  items: readonly BotItem[]
  workspaces: readonly Worktree[]
  workspaceChats: Readonly<Record<string, string>>
  lineageChildrenByParentIdentity: ReadonlyMap<string, Worktree[]>
  workerLines: BotWorkerLines
  onOpen: () => void
  onEdit: () => void
}): React.JSX.Element {
  const t = useTranslate()
  const foldId = `lane:${lane.id}`
  const foldKey = botChatFoldKey(bot.hostId, bot.id, foldId)
  const storedFold = useAppStoreKey('botChatFolds', (folds) => folds[foldKey])
  const setBotChatFold = appStoreActions.setBotChatFold
  const { highlight } = useBotChatPress(bot, lane.currentSessionId ?? lane.currentChatId ?? '')
  const workerSummary = useMemo(
    () => laneWorkersByAffiliation(lane, chats, items),
    [lane, chats, items]
  )
  const itemSummary = useMemo(() => summarizeLaneItemStatus(items, lane), [items, lane])

  const affiliatedLines = useMemo(() => {
    const workerIds = new Set(
      [...workerSummary.running, ...workerSummary.finished]
        .map((worker) => worker.worktreeId)
        .filter((id): id is string => Boolean(id))
    )
    const chatIds = new Set(
      [lane.currentChatId, lane.currentSessionId].filter((id): id is string => Boolean(id))
    )
    return workspaces.filter((line) => {
      const chatOfLine = workspaceChats[line.id]
      return (chatOfLine !== undefined && chatIds.has(chatOfLine)) || workerIds.has(line.id)
    })
  }, [workspaces, workspaceChats, lane.currentChatId, lane.currentSessionId, workerSummary])

  const foldable = affiliatedLines.length > 0
  const open = foldable && storedFold === 'open'
  const LaneIcon = lane.slug === 'home' ? House : BotLaneIcon
  const needsYouAlert =
    workerSummary.needsYouWorkerCount > 0 || itemSummary.priorityStatus === 'needs_you'
  const failedAlert = workerSummary.failedWorkerCount > 0
  const trailingParts = [
    workerSummary.activeWorkerCount > 0 ? String(workerSummary.activeWorkerCount) : null,
    itemSummary.openCount > 0 ? `${itemSummary.openCount}i` : null
  ].filter(Boolean)
  const trailing = trailingParts.length > 0 ? trailingParts.join(' · ') : null

  const pressRow = (event: { detail: number; repeat?: boolean }): void => {
    if (event.detail > 1 || event.repeat) {
      return
    }
    if (active) {
      highlight()
    }
    void openBotLane(bot, lane.id)
  }

  return (
    <div className="flex flex-col gap-1" data-sidebar-pinned-lane={lane.slug}>
      <BotLaneContextMenu
        bot={bot}
        lane={lane}
        onOpen={() => pressRow({ detail: 1 })}
        onEdit={onEdit}
      >
        <div
          role="button"
          data-bot-sidebar-lane={lane.id}
          aria-label={lane.name}
          aria-current={active ? 'true' : undefined}
          tabIndex={0}
          aria-expanded={foldable ? open : undefined}
          title={lane.purpose}
          className={cn(
            'group/bot-chat flex h-6 min-w-0 cursor-pointer items-center gap-1.5 rounded-md pr-0.5 pl-1 text-xs text-muted-foreground outline-none hover:bg-sidebar-accent focus-visible:ring-[3px] focus-visible:ring-ring/50',
            active && 'bg-sidebar-accent'
          )}
          onClick={pressRow}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              pressRow(event)
            }
          }}
        >
          <LaneIcon className="size-3 shrink-0 text-muted-foreground" />
          <span
            className={cn('min-w-0 flex-1 truncate text-foreground', active && 'font-semibold')}
          >
            {lane.name}
          </span>
          {needsYouAlert ? (
            <span
              data-lane-alert="needs-you"
              title={t('bots.lanes.alertNeedsYou', 'Needs your decision')}
              className="size-[7px] shrink-0 rounded-full bg-agent-question"
            />
          ) : failedAlert ? (
            <CircleX
              data-lane-alert="failed"
              aria-label={t('bots.lanes.alertFailed', 'Has failed worker')}
              className="size-3 shrink-0 text-destructive"
            />
          ) : itemSummary.priorityStatus ? (
            <BotItemStatusIcon status={itemSummary.priorityStatus} />
          ) : null}
          <BotChatRowEnd
            text={trailing}
            fold={
              foldable
                ? {
                    open,
                    name: lane.name,
                    onToggle: () =>
                      setBotChatFold(bot.hostId, bot.id, foldId, open ? 'folded' : 'open')
                  }
                : null
            }
            menu={
              <BotLaneMoreButton
                bot={bot}
                lane={lane}
                onOpen={() => pressRow({ detail: 1 })}
                onEdit={onEdit}
              />
            }
            className="max-w-[50%]"
          />
        </div>
      </BotLaneContextMenu>
      {open ? (
        <div className="ml-3 flex flex-col gap-1">
          <AttachedWorktreeCards
            roots={affiliatedLines}
            lineageChildrenByParentIdentity={lineageChildrenByParentIdentity}
            compactLine
            lineOwnerHostId={bot.hostId}
            {...workerLines}
            onOpen={onOpen}
          />
        </div>
      ) : null}
    </div>
  )
}
