import { useState } from 'react'
import { ArrowRightLeft } from 'lucide-react'
import { toast } from 'sonner'
import { Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { useTranslate } from '@/i18n/use-translate'
import { callBotRpc } from '@/lib/bot-hosts'
import { BOTS_ITEM_MOVE_LANE_CAPABILITY } from '../../../../../shared/bot-runtime-capabilities'
import type { Bot } from '../../../../../shared/bot-types'
import {
  canMoveBotItem,
  currentLaneMove,
  matchesItemLane
} from '../../../../../shared/bots/bot-item-lane-move'
import type { BotItem, BotItemEvent } from '../../../../../shared/bots/bot-items'
import type { BotLaneView } from '../../../../../shared/bots/bot-lanes'
import type { BotItemsOwnerMoveLaneParams } from '../../../../../shared/rpc-contract/bots-items-params'
import { botHostTakes } from '../bot-host-capability'
import { refreshBotLanes } from '../use-bot-lanes'
import { rereadBotItemView } from './use-bot-item-view'

type Cursor = { itemVersion: number; lastEventId: string }

async function moveLane(bot: Bot, params: BotItemsOwnerMoveLaneParams): Promise<Cursor> {
  try {
    return await callBotRpc<Cursor>(bot, 'bots.items.owner.moveLane', params)
  } finally {
    rereadBotItemView(bot, params.item)
    refreshBotLanes(bot)
  }
}

export type BotItemLaneMoveOptions = {
  available: BotLaneView[]
  source: BotLaneView | undefined
  choices: BotLaneView[]
}

/** The lanes an item can move to, or null when its host cannot move it. */
export function botItemLaneMoveOptions(
  bot: Bot,
  item: BotItem,
  lanes: readonly BotLaneView[]
): BotItemLaneMoveOptions | null {
  if (bot.id !== item.owner.botId || !botHostTakes(bot, BOTS_ITEM_MOVE_LANE_CAPABILITY)) {
    return null
  }
  const available = lanes.filter((lane) => matchesItemLane(item, lane))
  const source = available.find((lane) => lane.id === item.lane?.id)
  if (item.lane && !source) {
    return null
  }
  return { available, source, choices: available.filter((lane) => lane.id !== source?.id) }
}

export function BotItemMoveLane({
  bot,
  item,
  lanes,
  lastEvent
}: {
  bot: Bot
  item: BotItem
  lanes: readonly BotLaneView[]
  lastEvent?: BotItemEvent
}): React.JSX.Element | null {
  const t = useTranslate()
  const [menuOpen, setMenuOpen] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<{ handoff: boolean; message: string } | null>(null)
  const [sent, setSent] = useState(false)
  const options = botItemLaneMoveOptions(bot, item, lanes)
  if (!options) {
    return null
  }
  const { available, source, choices } = options
  const movable = canMoveBotItem(item)
  const identity = { botId: bot.id, item: item.uid, expectedVersion: item.version }
  const receipt =
    source &&
    lastEvent?.id === item.lastEventId &&
    lastEvent.kind === 'reassigned_lane' &&
    lastEvent.actor.kind === 'owner' &&
    currentLaneMove(lastEvent.data, source)
      ? lastEvent.data
      : null
  const confirmed = sent || receipt?.handoffSent === true
  const previous =
    receipt &&
    available.find((lane) => lane.id === receipt.from && lane.version === receipt.fromVersion)
  const undo: BotItemsOwnerMoveLaneParams | null =
    source && receipt
      ? previous
        ? {
            ...identity,
            action: 'move',
            fromLaneId: source.id,
            laneId: previous.id,
            laneVersion: previous.version
          }
        : receipt.from === null
          ? { ...identity, action: 'undoToChat', laneId: source.id, laneVersion: source.version }
          : null
      : null
  const submit = async (
    params: BotItemsOwnerMoveLaneParams,
    target?: BotLaneView
  ): Promise<void> => {
    setPending(true)
    setError(null)
    try {
      await moveLane(bot, params)
      if (params.action === 'handoff') {
        setSent(true)
      } else if (target) {
        toast.success(
          t('bots.items.moveLane.moved', 'Moved #{{number}} to {{lane}} without waking the bot.', {
            number: item.number,
            lane: target.name
          })
        )
      } else {
        toast.success(t('bots.items.moveLane.undone', 'Move undone'))
      }
    } catch {
      setError({
        handoff: params.action === 'handoff',
        message:
          params.action === 'handoff'
            ? t(
                'bots.items.moveLane.deliveryFailed',
                'Item moved, but handoff delivery was not confirmed. Check the lane.'
              )
            : target
              ? t('bots.items.moveLane.failed', 'Move not confirmed. Check the item and lane.')
              : t('bots.items.moveLane.undoFailed', 'Could not undo. Check the item and lane.')
      })
    }
    setPending(false)
  }
  const label = t('bots.items.moveLane.label', 'Move to lane')
  const busy = t('bots.items.moveLane.busy', 'Only open items without active work can move.')
  return (
    <>
      {choices.length > 0 && (
        <DropdownMenu onOpenChange={setMenuOpen}>
          <Tooltip>
            <TooltipTrigger asChild>
              <DropdownMenuTrigger asChild>
                <Button
                  size="xs"
                  variant="ghost-muted"
                  disabled={pending}
                  className="ml-auto max-w-1/2"
                  aria-label={label}
                >
                  <ArrowRightLeft className="size-3" />
                  <span className="truncate @max-[340px]/item-pane:hidden">{label}</span>
                </Button>
              </DropdownMenuTrigger>
            </TooltipTrigger>
            {!menuOpen && <TooltipContent>{label}</TooltipContent>}
          </Tooltip>
          <DropdownMenuContent align="end" className="w-64">
            <DropdownMenuLabel className="whitespace-normal wrap-anywhere">
              {movable
                ? t(
                    'bots.items.moveLane.scope',
                    'Only future replies move. The original chat, workspace, leases and in-flight workers stay put.'
                  )
                : busy}
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
            {choices.map((lane) => (
              <DropdownMenuItem
                key={lane.id}
                disabled={!movable || pending}
                onSelect={() =>
                  void submit(
                    {
                      ...identity,
                      action: 'move',
                      laneId: lane.id,
                      laneVersion: lane.version,
                      fromLaneId: source?.id ?? null
                    },
                    lane
                  )
                }
              >
                <span className="truncate" title={lane.name}>
                  {lane.name}
                </span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {error && !(error.handoff && confirmed) && (
        <p role="alert" className="basis-full text-xs wrap-anywhere text-destructive">
          {error.message}
        </p>
      )}
      {receipt && source && (
        <div className="flex min-w-0 basis-full flex-wrap items-center justify-end gap-1 text-xs wrap-anywhere text-muted-foreground">
          {confirmed ? (
            <span role="status">{t('bots.items.moveLane.sent', 'Handoff sent')}</span>
          ) : !movable ? (
            busy
          ) : source.currentSessionId ? (
            <Button
              size="xs"
              variant="outline"
              className="h-auto min-h-6 max-w-full whitespace-normal"
              disabled={pending}
              onClick={() =>
                void submit({
                  ...identity,
                  action: 'handoff',
                  laneId: source.id,
                  laneVersion: source.version,
                  lastEventId: item.lastEventId
                })
              }
            >
              {t('bots.items.moveLane.continue', 'Hand off and continue')}
            </Button>
          ) : source.currentChatId || !receipt.emptyAtMove || source.memberships?.length ? (
            <span>
              {t(
                'bots.items.moveLane.unavailable',
                'The lane session is unavailable. Restore it or undo the move and choose a lane again.'
              )}
            </span>
          ) : (
            <span>
              {t(
                'bots.items.moveLane.openFirst',
                'Open the target lane first, then return here to confirm the handoff.'
              )}
            </span>
          )}
          {undo && (
            <Button
              size="xs"
              variant="ghost-muted"
              className="h-auto min-h-6 max-w-full whitespace-normal"
              disabled={pending || !movable}
              onClick={() => void submit(undo)}
            >
              {t('bots.items.moveLane.undo', 'Undo')}
            </Button>
          )}
        </div>
      )}
    </>
  )
}
