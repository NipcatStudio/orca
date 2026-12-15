// Compact fixed top bar for the open item's linked chat or lane, kept outside the scroller so
// reading long activity threads never hides the jump back to the originating conversation.
import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react'
import { createNonSecureContextUuid } from '../../../../../shared/identifiers/non-secure-context-uuid'
import { cn } from '@/lib/class-names'
import { useTranslate } from '@/i18n/use-translate'
import type { Bot } from '../../../../../shared/bot-types'
import type { BotItem, BotItemEvent } from '../../../../../shared/bots/bot-items'
import { botItemPinnedPage } from '../../../../../shared/bots/bot-item-pinned-page'
import { useItemTopicChannels } from '../use-item-topic-channels'
import { BotItemExternalSync } from './BotItemExternalSync'
import { isOpenBotItemStatus } from '../../../../../shared/bots/bot-items'
import { useBotLanes } from '../use-bot-lanes'
import type { BotLaneView } from '../../../../../shared/bots/bot-lanes'
import { BotItemMoveLane, botItemLaneMoveOptions } from './BotItemMoveLane'
import {
  movePinnedChip,
  pinnedOrderKey,
  readPinnedOrder,
  savePinnedOrder,
  type PinnedChip
} from './bot-item-pinned-order'
import { BotItemChatLink, BotItemOriginalChatLink } from './BotItemChatLink'
import { BotItemPinnedPageChip } from './BotItemPinnedPageChip'
import type { BotItemFileContext } from './bot-item-file-open'
import {
  botItemChatTarget,
  hasBotItemChatTarget,
  type BotItemChatTarget
} from './bot-item-chat-target'

export type BotItemChatLocation = {
  lanes: readonly BotLaneView[]
  chat: BotItemChatTarget
  hasChat: boolean
  title: string
  fieldLabel: string
}

export function useBotItemChatLocation(
  bot: Bot,
  item: Pick<BotItem, 'lane'> & { chat?: BotItem['chat'] | null },
  fallbackChatTitle?: string
): BotItemChatLocation {
  const t = useTranslate()
  const { lanes } = useBotLanes(bot, false)
  const chat = botItemChatTarget(bot, item, lanes)
  const hasChat = hasBotItemChatTarget(chat)
  const title = chat.lane
    ? chat.lane.name
    : chat.isHome
      ? t('bots.items.homeChat', 'Home Chat')
      : (fallbackChatTitle ?? item.chat?.title ?? t('bots.items.chatFallback', 'Chat'))
  const fieldLabel = chat.lane
    ? t('bots.items.field.lane', 'Lane')
    : t('bots.items.field.chat', 'Chat')
  return { chat, hasChat, title, fieldLabel, lanes }
}

export function BotItemPinnedChatBar({
  bot,
  chat,
  hasChat,
  title,
  fieldLabel,
  item,
  lastEvent,
  lanes,
  deleted,
  fileContext
}: BotItemChatLocation & {
  bot: Bot
  item: BotItem
  lastEvent?: BotItemEvent
  deleted: boolean
  fileContext?: BotItemFileContext
}): React.JSX.Element | null {
  const t = useTranslate()
  const { names } = useItemTopicChannels(bot)
  const showSync =
    !deleted && bot.id === item.owner.botId && isOpenBotItemStatus(item.status) && names.length > 0
  const page = botItemPinnedPage(item.links)
  const hasMove = !deleted && (botItemLaneMoveOptions(bot, item, lanes)?.choices.length ?? 0) > 0
  if (!hasChat && !page && !hasMove && !showSync) {
    return null
  }
  const { originalChat, ...primaryChat } = chat
  const chips = {
    chat: hasChat && (
      <>
        <span className="shrink-0 text-xs text-muted-foreground @max-md/pins:hidden">
          {fieldLabel}
        </span>
        <BotItemChatLink
          bot={bot}
          chat={primaryChat}
          title={title}
          appearance="pill"
          className="max-w-sm"
          ariaLabel={t('bots.items.view.subWhere', 'Item {{number}} · {{chat}}', {
            number: item.number,
            chat: title
          })}
        />
      </>
    ),
    original: hasChat && originalChat && !originalChat.gone && (
      <BotItemOriginalChatLink bot={bot} original={originalChat} appearance="pill" />
    ),
    page: page && <BotItemPinnedPageChip bot={bot} page={page} fileContext={fileContext} />
  }
  return (
    <div
      data-bot-item-pinned-chat-bar=""
      className={cn(
        '@container/pins grid shrink-0 items-center gap-y-1 border-b border-border/60 bg-[var(--bot-item-surface,var(--sidebar))] px-[var(--bot-item-gutter,20px)] py-1.5',
        showSync ? 'grid-cols-[minmax(0,1fr)_auto_auto]' : 'grid-cols-[minmax(0,1fr)_auto]'
      )}
    >
      <PinnedChips key={JSON.stringify([pinnedOrderKey(bot), item.uid])} bot={bot} chips={chips} />
      {showSync && (
        <BotItemExternalSync
          key={item.uid}
          bot={bot}
          item={item}
          lane={lanes.find((entry) => entry.id === item.lane?.id) ?? item.lane}
          channels={names}
        />
      )}
      {!deleted && (
        <BotItemMoveLane
          key={`${item.uid}:${item.lastEventId}`}
          bot={bot}
          item={item}
          lanes={lanes}
          lastEvent={lastEvent}
        />
      )}
    </div>
  )
}

const chipType = 'application/x-orca-item-chip'

function PinnedChips({
  bot,
  chips
}: {
  bot: Bot
  chips: Record<PinnedChip, React.ReactNode>
}): React.JSX.Element {
  const barInstanceId = useId()
  const [order, setOrder] = useState(() => readPinnedOrder(bot))
  const [dragging, setDragging] = useState<PinnedChip | null>(null)
  const [over, setOver] = useState<PinnedChip | null>(null)
  const drag = useRef<{ token: string; barInstanceId: string; kind: PinnedChip } | null>(null)
  const visible = order.filter((id) => chips[id])
  const endDrag = useCallback(() => {
    drag.current = null
    setDragging(null)
    setOver(null)
  }, [])
  const sourceVisible = dragging !== null && visible.includes(dragging)
  useLayoutEffect(() => {
    window.addEventListener('blur', endDrag)
    return () => window.removeEventListener('blur', endDrag)
  }, [endDrag])
  useLayoutEffect(() => {
    if (dragging && !sourceVisible) {
      endDrag()
    }
  }, [dragging, sourceVisible, endDrag])

  return (
    <div className="flex min-w-0 items-center gap-2 @max-xs/pins:gap-1">
      {visible.map((id) => (
        <div
          key={id}
          draggable={visible.length > 1}
          className={cn(
            'flex w-fit flex-initial items-center gap-2 rounded-full',
            id === 'original' ? 'shrink-0' : 'min-w-16 @max-xs/pins:min-w-10',
            id === 'chat' && '@md/pins:min-w-28',
            dragging === id && 'opacity-50',
            over === id && 'ring-2 ring-ring/60'
          )}
          onDragStart={(event) => {
            const current = { token: createNonSecureContextUuid(), barInstanceId, kind: id }
            event.dataTransfer.effectAllowed = 'move'
            event.dataTransfer.setData(chipType, JSON.stringify(current))
            drag.current = current
            setDragging(id)
          }}
          onDragOver={(event) => {
            if (sourceVisible && dragging !== id && event.dataTransfer.types.includes(chipType)) {
              event.preventDefault()
              event.dataTransfer.dropEffect = 'move'
              setOver(id)
            }
          }}
          onDragLeave={(event) => {
            const next = event.relatedTarget
            if (!(next instanceof Node) || !event.currentTarget.contains(next)) {
              setOver(null)
            }
          }}
          onDrop={(event) => {
            const current = drag.current
            endDrag()
            if (
              !current ||
              current.barInstanceId !== barInstanceId ||
              current.kind === id ||
              !visible.includes(current.kind) ||
              !visible.includes(id) ||
              event.dataTransfer.getData(chipType) !== JSON.stringify(current)
            ) {
              return
            }
            event.preventDefault()
            event.stopPropagation()
            const next = movePinnedChip(order, current.kind, id)
            setOrder(next)
            savePinnedOrder(bot, next)
          }}
          onDragEnd={endDrag}
        >
          {chips[id]}
        </div>
      ))}
    </div>
  )
}
