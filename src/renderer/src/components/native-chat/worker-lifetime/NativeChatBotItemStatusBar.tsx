import type { ComponentProps } from 'react'
import { History, House } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import { resolveSessionBotLane } from '../../../../../shared/bots/bot-lane-chat-membership'
import { openBotLane } from '../../bots/bot-session-open'
import { BotLaneIcon } from '../../bots/bot-lane-icon'
import { ItemStatusPill, useSessionBotItems } from '../../bots/items/ItemStatusPill'
import { useBotLanes } from '../../bots/use-bot-lanes'
import { NativeChatSessionStatusBar } from './NativeChatSessionStatusBar'
import { NativeChatWorkerBotLink } from './NativeChatWorkerBotLink'

export function NativeChatBotItemStatusBar({
  pane,
  bot
}: {
  pane: ComponentProps<typeof NativeChatSessionStatusBar>['pane']
  bot: Parameters<typeof useSessionBotItems>[0]
}) {
  const t = useTranslate()
  const { lanes } = useBotLanes(bot, false)
  const laneMatch = bot ? resolveSessionBotLane(lanes, pane.sessionId) : null
  const items = useSessionBotItems(
    bot,
    pane.sessionId,
    laneMatch ? { id: laneMatch.lane.id, status: laneMatch.status } : null
  )
  const LaneIcon = laneMatch?.lane.slug === 'home' ? House : BotLaneIcon
  const leading =
    bot && (laneMatch || items.length > 0) ? (
      <div className="flex min-w-0 items-center gap-1.5">
        {laneMatch ? (
          laneMatch.status === 'current' ? (
            <span
              data-bot-lane-pill=""
              title={laneMatch.lane.purpose}
              className="inline-flex h-6 max-w-44 shrink-0 items-center gap-1 rounded-xl border border-border bg-muted/50 px-2 text-xs text-foreground"
            >
              <LaneIcon className="size-3 shrink-0 text-muted-foreground" />
              <span className="truncate">{laneMatch.lane.name}</span>
            </span>
          ) : (
            <button
              type="button"
              data-bot-lane-pill=""
              title={
                laneMatch.lane.state === 'active'
                  ? t(
                      'bots.lanes.viewCurrentSession',
                      'Retired lane session. Open current session for {{name}}.',
                      { name: laneMatch.lane.name }
                    )
                  : t('bots.lanes.archivedNotice', 'Archived lane: {{name}}', {
                      name: laneMatch.lane.name
                    })
              }
              disabled={laneMatch.lane.state !== 'active'}
              onClick={() => {
                if (laneMatch.lane.state === 'active') {
                  void openBotLane(bot, laneMatch.lane.id)
                }
              }}
              className="inline-flex h-6 max-w-52 shrink-0 items-center gap-1 rounded-xl border border-dashed border-border bg-muted/40 px-2 text-xs text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none"
            >
              <History className="size-3 shrink-0" />
              <span className="truncate">
                {t('bots.lanes.retiredBadge', '{{name}} · History', { name: laneMatch.lane.name })}
              </span>
            </button>
          )
        ) : null}
        {items.length > 0 ? <ItemStatusPill bot={bot} items={items} /> : null}
      </div>
    ) : null
  return (
    <NativeChatSessionStatusBar
      pane={pane}
      leading={leading}
      workerLeading={<NativeChatWorkerBotLink sessionId={pane.sessionId} />}
    />
  )
}
