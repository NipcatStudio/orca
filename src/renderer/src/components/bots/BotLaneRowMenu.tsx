import type React from 'react'
import { Archive, ArrowUpRight, Ellipsis, Pencil, RotateCcw } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger
} from '@/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import type { Bot } from '../../../../shared/bot-types'
import type { BotLaneView } from '../../../../shared/bots/bot-lanes'
import { botErrorMessage } from './bot-presentation'
import { openBotLane } from './bot-session-open'
import { archiveBotLaneRpc, resetBotLaneRpc } from './use-bot-lanes'

type MenuKind = 'dropdown' | 'context'

function BotLaneMenuItems({
  bot,
  lane,
  workspaceId,
  kind,
  onOpen,
  onEdit
}: {
  bot: Bot
  lane: BotLaneView
  workspaceId?: string
  kind: MenuKind
  onOpen: () => void
  onEdit: () => void
}): React.JSX.Element {
  const t = useTranslate()
  const Item = kind === 'context' ? ContextMenuItem : DropdownMenuItem
  const Separator = kind === 'context' ? ContextMenuSeparator : DropdownMenuSeparator

  const handleReset = (): void => {
    void resetBotLaneRpc(bot, lane.slug, { handover: lane.slug !== 'home' })
      .then(() => void openBotLane(bot, lane.id, { workspaceId }))
      .catch((error: unknown) => {
        toast.error(botErrorMessage(error))
      })
  }

  const handleArchive = (): void => {
    void archiveBotLaneRpc(bot, lane.slug).catch((error: unknown) => {
      toast.error(botErrorMessage(error))
    })
  }

  return (
    <>
      <Item onSelect={onOpen}>
        <ArrowUpRight className="size-3.5" />
        {t('bots.lanes.menu.open', 'Open')}
      </Item>
      <Item onSelect={handleReset}>
        <RotateCcw className="size-3.5" />
        {t('bots.lanes.menu.reset', 'Reset context')}
      </Item>
      <Item onSelect={onEdit}>
        <Pencil className="size-3.5" />
        {t('bots.lanes.menu.edit', 'Edit charter')}
      </Item>
      {lane.slug !== 'home' ? (
        <>
          <Separator />
          <Item variant="destructive" onSelect={handleArchive}>
            <Archive className="size-3.5" />
            {t('bots.lanes.menu.archive', 'Archive lane')}
          </Item>
        </>
      ) : null}
    </>
  )
}

export function BotLaneContextMenu({
  bot,
  lane,
  workspaceId,
  onOpen,
  onEdit,
  children
}: {
  bot: Bot
  lane: BotLaneView
  workspaceId?: string
  onOpen: () => void
  onEdit: () => void
  children: React.ReactElement
}): React.JSX.Element {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent className="w-48">
        <BotLaneMenuItems
          bot={bot}
          lane={lane}
          workspaceId={workspaceId}
          kind="context"
          onOpen={onOpen}
          onEdit={onEdit}
        />
      </ContextMenuContent>
    </ContextMenu>
  )
}

export function BotLaneMoreButton({
  bot,
  lane,
  workspaceId,
  onOpen,
  onEdit,
  className
}: {
  bot: Bot
  lane: BotLaneView
  workspaceId?: string
  onOpen: () => void
  onEdit: () => void
  className?: string
}): React.JSX.Element {
  const t = useTranslate()
  return (
    <DropdownMenu modal={false}>
      <span
        data-chat-menu=""
        className={cn(
          'opacity-0 group-hover/bot-chat:opacity-100 focus-within:opacity-100 has-[[data-state=open]]:opacity-100',
          className
        )}
      >
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost-on-accent"
            size="icon-xs"
            aria-label={t('bots.lanes.actions', 'Lane actions')}
            className="relative"
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
          >
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
      </span>
      <DropdownMenuContent
        align="end"
        className="w-48"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <BotLaneMenuItems
          bot={bot}
          lane={lane}
          workspaceId={workspaceId}
          kind="dropdown"
          onOpen={onOpen}
          onEdit={onEdit}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
