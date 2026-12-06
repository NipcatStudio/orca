// The item a chat session belongs to, as a pill on the session's top bar: one item opens its detail
// on a click, several open a list below the pill. The pill wears the top bar's neutral chrome (as the
// lane pill beside it); only its status glyph carries colour, as in the Items tab's rows.
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { cn } from '@/lib/class-names'
import { useLatestHandler } from '@/lib/use-latest-handler'
import type { Bot } from '../../../../../shared/bot-types'
import type { BotRef } from '@/lib/bot-hosts'
import {
  formatBotItemNumber,
  type BotItem,
  type BotItemStatus
} from '../../../../../shared/bots/bot-items'
import {
  botItemsLinkedToLane,
  botItemsLinkedToSession
} from '../../../../../shared/bots/bot-item-session-links'
import { chatPaneKey } from '../../../../../shared/agent-session/view/structured-agent-session-projection'
import { useAppStore } from '@/store'
import { selectVisibleAgentOrchestration } from '@/runtime/agent-orchestration/visible-agent-orchestration'
import { BotItemStatusIcon } from './BotItemStatusIcon'
import { openBotItem } from './bot-item-open'
import { useBotItems } from './use-bot-items'

const NO_ITEMS: readonly BotItem[] = []

// Which status the pill stands for when several items are linked: the one that wants the owner first.
const STATUS_RANK: Record<BotItemStatus, number> = {
  needs_you: 0,
  working: 1,
  waiting: 2,
  planned: 3,
  done: 4,
  canceled: 5
}

/** The pill's border and text per status: neutral chrome, open items in foreground, settled ones
 *  muted; Needs you keeps a faint orange hairline so it still stands out beside its glyph. */
const STATUS_TONES: Record<BotItemStatus, string> = {
  needs_you: 'border-agent-question/35 bg-muted/50 text-foreground',
  working: 'border-border bg-muted/50 text-foreground',
  waiting: 'border-border bg-muted/50 text-foreground',
  planned: 'border-dashed border-border bg-muted/40 text-muted-foreground',
  done: 'border-border bg-muted/40 text-muted-foreground',
  canceled: 'border-border bg-muted/40 text-muted-foreground'
}

export function itemStatusPillTone(status: BotItemStatus): string {
  return STATUS_TONES[status]
}

/** The item the pill names: the one furthest from done, and the newest of those. */
function pillItem(items: readonly BotItem[]): BotItem {
  return items.reduce((best, item) =>
    STATUS_RANK[item.status] < STATUS_RANK[best.status] ||
    (STATUS_RANK[item.status] === STATUS_RANK[best.status] &&
      item.lastActivityAt > best.lastActivityAt)
      ? item
      : best
  )
}

/** The chat session's items, from the bot's live Items read (never only what the tab last showed). */
export function useSessionBotItems(
  bot: Bot | null,
  sessionId: string,
  lane?: { id: string; status: 'current' | 'retired' } | null
): readonly BotItem[] {
  const dispatchId = useAppStore(
    (state) => selectVisibleAgentOrchestration(state)[chatPaneKey(sessionId)]?.dispatchId ?? null
  )
  const items = useBotItems(bot).read?.items ?? NO_ITEMS
  const laneId = lane?.status === 'current' ? lane.id : null
  return useMemo(
    () =>
      bot === null
        ? NO_ITEMS
        : laneId !== null
          ? botItemsLinkedToLane(items, laneId, dispatchId)
          : botItemsLinkedToSession(items, sessionId, dispatchId),
    [bot, items, sessionId, dispatchId, laneId]
  )
}

export function ItemStatusPill({
  bot,
  items
}: {
  bot: BotRef
  items: readonly BotItem[]
}): React.JSX.Element | null {
  // Why derived: the items change under the list, and one item needs no list at all.
  const multiple = items.length > 1
  const [listing, setListing] = useState(false)
  const expanded = multiple && listing
  const root = useRef<HTMLDivElement | null>(null)
  const pill = useRef<HTMLButtonElement | null>(null)
  const listId = useId()
  useDismissOnOutsidePress(root, expanded, () => setListing(false))
  useEffect(() => {
    if (!expanded) {
      return
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setListing(false)
        pill.current?.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [expanded])
  if (items.length === 0) {
    return null
  }
  const primary = pillItem(items)
  const open = (item: BotItem): void => {
    setListing(false)
    openBotItem(bot, item.uid)
  }
  return (
    // Why capped: a long title must not crowd the top bar; the full title shows on hover.
    <div ref={root} className="relative max-w-64 min-w-0">
      <button
        ref={pill}
        type="button"
        data-item-status-pill=""
        aria-expanded={multiple ? expanded : undefined}
        aria-controls={multiple && expanded ? listId : undefined}
        title={primary.title}
        className={cn(
          'flex h-6 max-w-full min-w-0 items-center gap-1.5 rounded-xl border px-2 text-xs whitespace-nowrap outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50 motion-reduce:transition-none',
          itemStatusPillTone(primary.status),
          expanded && 'bg-accent'
        )}
        onClick={() => (multiple ? setListing((value) => !value) : open(primary))}
      >
        <BotItemStatusIcon status={primary.status} />
        <span className="shrink-0 tabular-nums text-muted-foreground">
          {formatBotItemNumber(primary.number)}
        </span>{' '}
        <span className="min-w-0 truncate">{primary.title}</span>
        {multiple ? (
          <>
            <span className="shrink-0 tabular-nums text-muted-foreground">+{items.length - 1}</span>
            <ChevronDown
              aria-hidden="true"
              className={cn(
                'size-3 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none',
                expanded && 'rotate-180'
              )}
            />
          </>
        ) : null}
      </button>
      {multiple && expanded ? (
        <ul
          id={listId}
          // Why below: the pane's top bar is in flow, so a list above it would clip or push the transcript.
          className="scrollbar-sleek absolute top-full left-0 z-30 mt-1 max-h-60 w-64 overflow-y-auto rounded-lg border border-border bg-popover p-1 text-xs shadow-lg"
        >
          {items.map((item) => (
            <li key={item.uid}>
              <button
                type="button"
                title={item.title}
                onClick={() => open(item)}
                className="flex w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <BotItemStatusIcon status={item.status} />
                <span className="min-w-0 truncate">
                  <span className="tabular-nums text-muted-foreground">
                    {formatBotItemNumber(item.number)}
                  </span>{' '}
                  {item.title}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

/** A press anywhere outside the pill and its list folds the list, as Escape does. */
function useDismissOnOutsidePress(
  root: React.RefObject<HTMLElement | null>,
  open: boolean,
  onOutside: () => void
): void {
  const dismiss = useLatestHandler(onOutside)
  useEffect(() => {
    if (!open) {
      return
    }
    const press = (event: PointerEvent): void => {
      const target = event.target
      if (target instanceof Node && !root.current?.contains(target)) {
        dismiss()
      }
    }
    document.addEventListener('pointerdown', press, true)
    return () => document.removeEventListener('pointerdown', press, true)
  }, [root, open, dismiss])
}
