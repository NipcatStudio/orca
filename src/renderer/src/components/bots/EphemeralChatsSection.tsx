import { useState } from 'react'
import { ChevronDown, ChevronRight, Eraser } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useTranslate } from '@/i18n/use-translate'
import {
  useDeleteOrcaChats,
  useOrcaChatDeleteHostReason
} from '@/lib/agent-session/chat-deletion/orca-chat-delete'
import type { Bot } from '#shared/bot-types'
import type { BotChatTreeChat } from '#shared/bots/chat-tree/bot-chat-tree'
import type { RetiredLaneChat } from '#shared/bots/bot-lane-chat-membership'
import { botChatTreeStepIsPartial } from '#shared/bots/chat-tree/bot-chat-tree-view'
import { BotChatPaging } from './chat-tree/BotChatRowControls'
import { BotChatTreeGroup } from './chat-tree/BotChatTreeGroup'

async function withClearing(
  setClearing: (clearing: boolean) => void,
  clear: () => Promise<unknown>
): Promise<void> {
  setClearing(true)
  try {
    await clear()
  } finally {
    setClearing(false)
  }
}

/** The Temp chats group under the pinned Home and lanes: folds on its own (never the pinned rows) and
 *  clears its settled chats in one confirmed step. */
export function EphemeralChatsSection({
  bot,
  workspaceId,
  chats,
  totalCount,
  clearable,
  offline,
  retiredChats,
  older,
  steps,
  onStep,
  hidePerson,
  workers,
  onFold,
  loadMore,
  onPromoteToLane,
  noneFromPick,
  pickName,
  showEmptyHint
}: {
  bot: Bot
  workspaceId?: string
  chats: readonly BotChatTreeChat[]
  /** Every temp chat in view, folded pages included. */
  totalCount: number
  /** The settled temp chats Clear may delete (`clearableBotTempChats`). */
  clearable: readonly BotChatTreeChat[]
  offline: boolean
  retiredChats: readonly RetiredLaneChat[]
  older: number
  steps: number
  onStep: (steps: number) => void
  hidePerson: boolean
  workers: ReadonlyMap<string, { open: boolean; limit: number }>
  onFold: (chatId: string, open: boolean, limit: number) => void
  loadMore: (chatId: string) => void
  onPromoteToLane?: (chat: BotChatTreeChat) => void
  noneFromPick: boolean
  pickName: string | null
  showEmptyHint: boolean
}): React.JSX.Element {
  const t = useTranslate()
  const [retiredOpen, setRetiredOpen] = useState(false)
  const [open, setOpen] = useState(true)
  const [clearing, setClearing] = useState(false)
  const deleteChats = useDeleteOrcaChats()
  const hostReason = useOrcaChatDeleteHostReason(bot.hostId)
  const clear = async (): Promise<void> =>
    withClearing(setClearing, () =>
      deleteChats(
        bot.hostId,
        clearable.map((chat) => chat.chatId),
        {
          title: t('bots.lanes.clearTempTitle', 'Clear {{count}} temp chats?', {
            count: clearable.length,
            defaultValue_one: 'Clear {{count}} temp chat?'
          }),
          description: t(
            'bots.lanes.clearTempDescription',
            "Deletes idle temp chats. Home, lanes, and chats that are replying, unread or running workers stay. This can't be undone."
          ),
          confirmLabel: t('bots.lanes.clearTempConfirm', 'Clear')
        }
      )
    )
  const Chevron = open ? ChevronDown : ChevronRight

  return (
    <section className="flex flex-col pt-1" data-ephemeral-chats-section="">
      <div className="flex items-center justify-between gap-2 px-0.5 pt-0.5">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="flex min-w-0 items-center gap-1 rounded-md px-1.5 py-1 text-left text-2xs font-semibold uppercase tracking-wider text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
        >
          <Chevron className="size-3.5 shrink-0" />
          <span className="truncate">{t('bots.lanes.tempHeading', 'Temp chats')}</span>
          <span className="shrink-0 tabular-nums font-normal">{totalCount}</span>
        </button>
        {clearable.length > 0 ? (
          <Button
            type="button"
            variant="ghost-muted"
            size="xs-compact"
            data-clear-temp-chats=""
            disabled={offline || clearing || hostReason !== null}
            title={
              hostReason ??
              t('bots.lanes.clearTempHint', 'Delete {{count}} idle temp chats', {
                count: clearable.length,
                defaultValue_one: 'Delete {{count}} idle temp chat'
              })
            }
            onClick={() => void clear()}
          >
            <Eraser />
            <span>{t('bots.lanes.clearTemp', 'Clear')}</span>
          </Button>
        ) : null}
      </div>
      {open ? (
        <>
          {noneFromPick ? (
            <p className="px-2 pt-1 text-2xs text-muted-foreground">
              {pickName
                ? t('bots.chats.noneFromPerson', 'No chats from {{name}}.', { name: pickName })
                : t('bots.chats.noneFromYou', 'No chats from you.')}
            </p>
          ) : null}
          {chats.map((chat) => (
            <BotChatTreeGroup
              key={chat.chatId}
              bot={bot}
              workspaceId={workspaceId}
              chat={chat}
              hidePerson={hidePerson}
              unfolded={workers.get(chat.chatId)?.open ?? false}
              limit={workers.get(chat.chatId)?.limit}
              onFold={(open, limit) => onFold(chat.chatId, open, limit)}
              loadMore={loadMore}
              onPromoteToLane={onPromoteToLane}
            />
          ))}
          {showEmptyHint ? (
            <p className="px-2 pt-1 text-2xs text-muted-foreground">
              {t(
                'bots.lanes.ephemeralEmpty',
                'One-off chats, Slack and Linear threads show up here. Promote any chat to a pinned lane from its menu.'
              )}
            </p>
          ) : null}
          <BotChatPaging
            more={
              older > 0
                ? [
                    {
                      label: botChatTreeStepIsPartial(older)
                        ? t('bots.chats.olderStep', 'Show 8 more · {{count}} older', {
                            count: older
                          })
                        : t('bots.chats.older', 'Show {{count}} older', { count: older }),
                      onClick: () => onStep(steps + 1)
                    }
                  ]
                : []
            }
            onFewer={steps > 0 ? () => onStep(0) : null}
            className="px-2 py-1 text-xs"
          />
        </>
      ) : null}
      {retiredChats.length > 0 ? (
        <div className="mt-1 flex flex-col border-t border-border/50 pt-1">
          <button
            type="button"
            aria-expanded={retiredOpen}
            onClick={() => setRetiredOpen((value) => !value)}
            className="flex items-center gap-1 rounded-md px-2 py-1 text-left text-2xs font-medium text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
          >
            {retiredOpen ? (
              <ChevronDown className="size-3.5 shrink-0" />
            ) : (
              <ChevronRight className="size-3.5 shrink-0" />
            )}
            <span>
              {t('bots.lanes.retiredHistoryHeading', 'Retired lane history ({{count}})', {
                count: retiredChats.length
              })}
            </span>
          </button>
          {retiredOpen
            ? retiredChats.map(({ chat, lane }) => (
                <BotChatTreeGroup
                  key={chat.chatId}
                  bot={bot}
                  workspaceId={workspaceId}
                  chat={chat}
                  hidePerson={hidePerson}
                  unfolded={workers.get(chat.chatId)?.open ?? false}
                  limit={workers.get(chat.chatId)?.limit}
                  onFold={(open, limit) => onFold(chat.chatId, open, limit)}
                  loadMore={loadMore}
                  laneTag={lane.name}
                  laneSlug={lane.slug}
                />
              ))
            : null}
        </div>
      ) : null}
    </section>
  )
}

/** Archived temp chats: restorable, searchable history kept out of the active temp list. */
export function ArchivedChatsSection({
  bot,
  workspaceId,
  archivedChats,
  hidePerson,
  workers,
  onFold,
  loadMore
}: {
  bot: Bot
  workspaceId?: string
  archivedChats: readonly BotChatTreeChat[]
  hidePerson: boolean
  workers: ReadonlyMap<string, { open: boolean; limit: number }>
  onFold: (chatId: string, open: boolean, limit: number) => void
  loadMore: (chatId: string) => void
}): React.JSX.Element | null {
  const t = useTranslate()
  const [open, setOpen] = useState(false)
  if (archivedChats.length === 0) {
    return null
  }
  return (
    <div className="mt-1 flex flex-col border-t border-border/50 pt-1">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex items-center gap-1 rounded-md px-2 py-1 text-left text-2xs font-medium text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
      >
        {open ? (
          <ChevronDown className="size-3.5 shrink-0" />
        ) : (
          <ChevronRight className="size-3.5 shrink-0" />
        )}
        <span>
          {t('bots.lanes.archivedTempHeading', 'Archived ({{count}})', {
            count: archivedChats.length
          })}
        </span>
      </button>
      {open
        ? archivedChats.map((chat) => (
            <BotChatTreeGroup
              key={chat.chatId}
              bot={bot}
              workspaceId={workspaceId}
              chat={chat}
              hidePerson={hidePerson}
              unfolded={workers.get(chat.chatId)?.open ?? false}
              limit={workers.get(chat.chatId)?.limit}
              onFold={(nextOpen, limit) => onFold(chat.chatId, nextOpen, limit)}
              loadMore={loadMore}
            />
          ))
        : null}
    </div>
  )
}
