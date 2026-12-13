import { useMemo, useState } from 'react'
import { ChevronRight, CircleX, House, Plus } from 'lucide-react'
import StatusIndicator from '@/components/sidebar/workspace-card/surface/StatusIndicator'
import { Button } from '@/components/ui/button'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import type { Bot } from '../../../../shared/bot-types'
import type { BotChatTreeChat } from '../../../../shared/bots/bot-chat-tree'
import { botItemsByDispatch } from '../../../../shared/bots/bot-item-groups'
import type { BotItem } from '../../../../shared/bots/bot-items'
import {
  laneWorkersByAffiliation,
  summarizeLaneItemStatus
} from '../../../../shared/bots/bot-lane-chat-membership'
import type { BotLaneView } from '../../../../shared/bots/bot-lanes'
import { FOLD_TOGGLE_CLASS, MENU_TAKES_PLACE, useBotChatPress } from './BotChatRowControls'
import { BotChatTreeWorkerRow } from './BotChatTreeWorkerRow'
import { BotLaneContextMenu, BotLaneMoreButton } from './BotLaneRowMenu'
import { openBotLane } from './bot-session-open'
import { useBotHomeFrontTab } from './use-bot-sidebar-older-chats'
import { BotLaneIcon } from './bot-lane-icon'
import { BotItemStatusIcon } from './items/BotItemStatusIcon'
import { itemStatusPillTone } from './items/ItemStatusPill'

export function PinnedLanesSection({
  bot,
  workspaceId,
  lanes,
  chats,
  items,
  offline,
  onNewLane,
  onEditLane
}: {
  bot: Bot
  workspaceId?: string
  lanes: readonly BotLaneView[]
  chats: readonly BotChatTreeChat[]
  items: readonly BotItem[]
  offline: boolean
  onNewLane: () => void
  onEditLane: (lane: BotLaneView) => void
}): React.JSX.Element {
  const t = useTranslate()
  const frontId = useBotHomeFrontTab(bot.folderWorkspaceId)?.entityId
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(() => new Set())
  const itemByDispatch = useMemo(() => botItemsByDispatch(items), [items])
  const toggleFold = (laneId: string): void => {
    setUnfolded((current) => {
      const next = new Set(current)
      if (next.has(laneId)) {
        next.delete(laneId)
      } else {
        next.add(laneId)
      }
      return next
    })
  }

  return (
    <section className="flex flex-col pb-1" data-pinned-lanes-section="">
      <div className="flex items-center justify-between gap-2 px-2 pt-1 pb-1">
        <span className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
          {t('bots.lanes.pinnedHeading', 'Pinned · Lanes')}
        </span>
        <Button
          type="button"
          variant="ghost-muted"
          size="xs-compact"
          disabled={offline}
          onClick={onNewLane}
        >
          <Plus />
          <span>{t('bots.lanes.new', 'New lane')}</span>
        </Button>
      </div>
      {lanes.map((lane) => (
        <PinnedLaneRow
          key={lane.id}
          bot={bot}
          workspaceId={workspaceId}
          lane={lane}
          active={frontId === (lane.currentSessionId ?? lane.currentChatId)}
          chats={chats}
          items={items}
          itemByDispatch={itemByDispatch}
          open={unfolded.has(lane.id)}
          onToggleFold={() => toggleFold(lane.id)}
          onEdit={() => onEditLane(lane)}
        />
      ))}
    </section>
  )
}

function PinnedLaneRow({
  bot,
  workspaceId,
  lane,
  active,
  chats,
  items,
  itemByDispatch,
  open,
  onToggleFold,
  onEdit
}: {
  bot: Bot
  workspaceId?: string
  lane: BotLaneView
  active: boolean
  chats: readonly BotChatTreeChat[]
  items: readonly BotItem[]
  itemByDispatch: ReadonlyMap<string, BotItem>
  open: boolean
  onToggleFold: () => void
  onEdit: () => void
}): React.JSX.Element {
  const t = useTranslate()
  const { highlight } = useBotChatPress(bot, lane.currentSessionId ?? lane.currentChatId ?? '')
  const workerSummary = useMemo(
    () => laneWorkersByAffiliation(lane, chats, items),
    [lane, chats, items]
  )
  const itemSummary = useMemo(() => summarizeLaneItemStatus(items, lane), [items, lane])
  const allWorkers = useMemo(
    () => [...workerSummary.running, ...workerSummary.finished],
    [workerSummary.running, workerSummary.finished]
  )
  const foldable = allWorkers.length > 0
  const expanded = foldable && open
  const LaneIcon = lane.slug === 'home' ? House : BotLaneIcon
  const needsYouAlert =
    workerSummary.needsYouWorkerCount > 0 || itemSummary.priorityStatus === 'needs_you'
  const failedAlert = workerSummary.failedWorkerCount > 0

  const handleOpen = (): void => {
    if (active) {
      highlight()
    }
    void openBotLane(bot, lane.id, { workspaceId })
  }

  return (
    <div className="flex flex-col" data-pinned-lane={lane.slug}>
      <BotLaneContextMenu
        bot={bot}
        lane={lane}
        workspaceId={workspaceId}
        onOpen={handleOpen}
        onEdit={onEdit}
      >
        <div
          data-current={active ? 'true' : undefined}
          className={cn(
            'group/bot-chat relative flex w-full min-w-0 items-start gap-1 rounded-md py-1.5 pr-2 pl-2 hover:bg-accent',
            active && 'bg-accent'
          )}
        >
          <button
            type="button"
            aria-label={lane.name}
            className="absolute inset-0 rounded-md focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            onClick={(event) => {
              if (event.detail <= 1) {
                handleOpen()
              }
            }}
            onKeyDown={(event) => {
              if (event.repeat) {
                event.preventDefault()
              }
            }}
          />
          <span className="relative flex h-5 w-4 shrink-0 items-center justify-center">
            <LaneIcon
              className={cn(
                'size-3.5 text-muted-foreground',
                foldable &&
                  'group-hover/bot-chat:invisible group-has-[[data-fold]:focus-visible]/bot-chat:invisible',
                expanded && 'invisible'
              )}
            />
            {foldable ? (
              <button
                type="button"
                data-fold=""
                aria-expanded={expanded}
                aria-label={
                  expanded
                    ? t('bots.chats.fold', 'Fold {{name}}', { name: lane.name })
                    : t('bots.chats.unfold', 'Unfold {{name}}', { name: lane.name })
                }
                className={cn(
                  'absolute inset-0',
                  FOLD_TOGGLE_CLASS,
                  !expanded &&
                    'opacity-0 group-hover/bot-chat:opacity-100 focus-visible:opacity-100'
                )}
                onClick={(event) => {
                  event.stopPropagation()
                  onToggleFold()
                }}
              >
                <ChevronRight className={cn('size-3.5', expanded && 'rotate-90')} />
              </button>
            ) : null}
          </span>
          <span className="min-w-0 flex-1 pl-1">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="min-w-0 truncate text-[13px] font-medium text-foreground">
                {lane.name}
              </span>
              {needsYouAlert ? (
                <span
                  data-lane-alert="needs-you"
                  title={t('bots.lanes.alertNeedsYou', 'Needs your decision')}
                  className="size-[7px] shrink-0 rounded-full bg-agent-question"
                />
              ) : null}
              {failedAlert ? (
                <CircleX
                  data-lane-alert="failed"
                  aria-label={t('bots.lanes.alertFailed', 'Has failed worker')}
                  className="size-3 shrink-0 text-destructive"
                />
              ) : null}
              <span className="flex-1" />
              <span className="group/chat-end relative flex h-5 shrink-0 items-center justify-end gap-1.5">
                <span className={cn('flex shrink-0 items-center gap-1.5', MENU_TAKES_PLACE)}>
                  {workerSummary.activeWorkerCount > 0 ? (
                    <span
                      data-lane-worker-badge=""
                      className="inline-flex shrink-0 items-center gap-1 text-2xs text-muted-foreground tabular-nums"
                    >
                      <StatusIndicator status="working" showTooltip={false} />
                      <span>
                        {t('bots.lanes.workerCount', '{{count}} worker', {
                          count: workerSummary.activeWorkerCount,
                          defaultValue_plural: '{{count}} workers'
                        })}
                      </span>
                    </span>
                  ) : null}
                  {itemSummary.priorityStatus ? (
                    <span
                      data-lane-item-badge={itemSummary.priorityStatus}
                      className={cn(
                        'inline-flex h-4.5 shrink-0 items-center gap-1 rounded-full border px-1.5 text-3xs whitespace-nowrap tabular-nums',
                        itemStatusPillTone(itemSummary.priorityStatus)
                      )}
                    >
                      <BotItemStatusIcon status={itemSummary.priorityStatus} />
                      <span>
                        {itemSummary.priorityStatus === 'needs_you'
                          ? t('bots.lanes.itemsNeedsYou', '{{count}} needs you', {
                              count: itemSummary.needsYouCount
                            })
                          : t('bots.lanes.itemsOpen', '{{count}} open', {
                              count: itemSummary.openCount
                            })}
                      </span>
                    </span>
                  ) : null}
                </span>
                <BotLaneMoreButton
                  bot={bot}
                  lane={lane}
                  workspaceId={workspaceId}
                  onOpen={handleOpen}
                  onEdit={onEdit}
                  className="absolute top-1/2 right-0 -translate-y-1/2"
                />
              </span>
            </span>
            <span
              title={lane.purpose}
              className="block min-w-0 truncate text-2xs text-muted-foreground"
            >
              {lane.purpose}
            </span>
          </span>
        </div>
      </BotLaneContextMenu>
      {expanded ? (
        <div className="mb-1 ml-6 flex flex-col @max-[240px]:ml-3.5">
          {allWorkers.map((worker) => (
            <BotChatTreeWorkerRow
              key={`${lane.id}:${worker.dispatchId ?? worker.key}`}
              bot={bot}
              worker={worker}
              chat={lane.name}
              item={worker.dispatchId ? (itemByDispatch.get(worker.dispatchId) ?? null) : null}
            />
          ))}
        </div>
      ) : null}
    </div>
  )
}
