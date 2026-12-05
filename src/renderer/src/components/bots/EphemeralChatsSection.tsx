import { useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import type { Bot } from '../../../../shared/bot-types'
import type { BotChatTreeChat } from '../../../../shared/bots/bot-chat-tree'
import type { RetiredLaneChat } from '../../../../shared/bots/bot-lane-chat-membership'
import { botChatTreeStepIsPartial } from '../../../../shared/bots/bot-chat-tree-view'
import { BotChatPaging } from './BotChatRowControls'
import { BotChatTreeGroup } from './BotChatTreeGroup'

export function EphemeralChatsSection({
  bot,
  workspaceId,
  chats,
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

  return (
    <section className="flex flex-col pt-1" data-ephemeral-chats-section="">
      <div className="px-2 pt-1.5 pb-1 text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
        {t('bots.lanes.ephemeralHeading', 'Recent · Ephemeral chats')}
      </div>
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
      {retiredChats.length > 0 ? (
        <div className="mt-1 flex flex-col border-t border-border/50 pt-1">
          <button
            type="button"
            aria-expanded={retiredOpen}
            onClick={() => setRetiredOpen((open) => !open)}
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
                />
              ))
            : null}
        </div>
      ) : null}
    </section>
  )
}
