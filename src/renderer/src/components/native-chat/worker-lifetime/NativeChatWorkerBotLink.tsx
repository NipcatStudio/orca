// A bot-dispatched worker's top bar: the lane that dispatched it and the item it works on, found through
// every bot's chat tree and items, so a worker on another paired computer shows them as a local one does.
import { useMemo } from 'react'
import { House } from 'lucide-react'
import { useBots, useBotsEnabled } from '@/lib/bot-catalog'
import { useAppStore } from '@/store'
import { selectVisibleAgentOrchestration } from '@/runtime/agent-orchestration/visible-agent-orchestration'
import type { Bot } from '../../../../../shared/bot-types'
import { chatPaneKey } from '../../../../../shared/agent-session/view/structured-agent-session-projection'
import { resolveBotWorkerSessionLink } from '../../../../../shared/bots/bot-worker-session-link'
import { BotLaneIcon } from '../../bots/bot-lane-icon'
import { openBotLane } from '../../bots/bot-session-open'
import { ItemStatusPill } from '../../bots/items/ItemStatusPill'
import type { BotItem } from '../../../../../shared/bots/bot-items'
import { useBotItems } from '../../bots/items/use-bot-items'
import { useBotOwnChatTree } from '../../bots/use-bot-chat-tree'
import { useBotLanes } from '../../bots/use-bot-lanes'

const NO_ITEMS: readonly BotItem[] = []

/** One bot's claim on the worker session; renders nothing unless the bot dispatched it. */
function WorkerBotLink({
  bot,
  sessionId,
  contextDispatchId
}: {
  bot: Bot
  sessionId: string
  contextDispatchId: string | null
}): React.JSX.Element | null {
  const { chats } = useBotOwnChatTree(bot)
  const { lanes } = useBotLanes(bot, false)
  const items = useBotItems(bot, undefined, false).read?.items ?? NO_ITEMS
  const link = useMemo(
    () => resolveBotWorkerSessionLink({ sessionId, contextDispatchId, chats, items, lanes }),
    [sessionId, contextDispatchId, chats, items, lanes]
  )
  if (!link.lane && link.items.length === 0) {
    return null
  }
  const { lane } = link
  const LaneIcon = lane?.slug === 'home' ? House : BotLaneIcon
  return (
    <div data-worker-bot-link="" className="flex min-w-0 shrink items-center gap-1.5">
      {lane ? (
        <button
          type="button"
          data-bot-lane-pill=""
          title={lane.name}
          onClick={() => void openBotLane(bot, lane.id)}
          className="inline-flex h-6 max-w-32 shrink-0 items-center gap-1 rounded-xl border border-border bg-muted/50 px-2 text-xs text-foreground outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
        >
          <LaneIcon className="size-3 shrink-0 text-muted-foreground" />
          <span className="truncate">{lane.name}</span>
        </button>
      ) : null}
      {link.items.length > 0 ? <ItemStatusPill bot={bot} items={link.items} /> : null}
    </div>
  )
}

/** Mounted only on a temporary orchestration worker's bar; each bot checks whether it sent the worker. */
export function NativeChatWorkerBotLink({
  sessionId
}: {
  sessionId: string
}): React.JSX.Element | null {
  const bots = useBots(useBotsEnabled())
  const contextDispatchId = useAppStore(
    (state) => selectVisibleAgentOrchestration(state)[chatPaneKey(sessionId)]?.dispatchId ?? null
  )
  // A teammate's shared copy lists the owner's chats, not workers this window dispatched.
  const own = bots.filter((bot) => !bot.shareViewer)
  if (own.length === 0) {
    return null
  }
  return (
    <>
      {own.map((bot) => (
        <WorkerBotLink
          key={`${bot.hostId}:${bot.id}`}
          bot={bot}
          sessionId={sessionId}
          contextDispatchId={contextDispatchId}
        />
      ))}
    </>
  )
}
