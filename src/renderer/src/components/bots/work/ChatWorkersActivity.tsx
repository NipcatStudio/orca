import { useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, CircleX } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import { useFocusedChatWorkers } from '@/lib/focused-chat-workers'
import { openOrchestrationWorker } from '@/lib/open-orchestration-worker'
import { canStopOrchestrationWorker } from '@/lib/stop-orchestration-worker'
import { sessionWorkerLook } from '@/lib/orchestration-session-worker-status'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { botItemsByDispatch } from '#shared/bots/bot-item-groups'
import { formatBotItemNumber, type BotItem } from '#shared/bots/items/bot-items'
import { resolveSessionBotLane } from '#shared/bots/bot-lane-chat-membership'
import {
  sessionWorkerIsRunning,
  sessionWorkerNeverStarted,
  type OrchestrationSessionWorker
} from '../../../../../shared/orchestration-session-workers'
import { ActivitySection, workersHeading } from './ActivitySection'
import { WorkerActivityRow } from './WorkerActivityRow'
import { useBotForWorkspace } from '../../../lib/bots/workspaces/bot-workspace'
import { useBotItems } from '../items/list/use-bot-items'
import { useBotLanes } from '../use-bot-lanes'

const NO_ITEMS: readonly BotItem[] = []

type WorkerGroup = {
  id: string
  title: string
  workers: OrchestrationSessionWorker[]
  needsYouCount: number
  failedCount: number
}

/** The focused chat's workers: folded by Dispatch + itemUid / lane when belonging to a bot lane or item,
 *  or open then completed under "Workers" otherwise. */
export function ChatWorkersActivity(): React.JSX.Element | null {
  const t = useTranslate()
  const { tab, target, workers } = useFocusedChatWorkers(true)
  const workspaceId = useAppStoreKey('activeWorktreeId')
  const bot = useBotForWorkspace(workspaceId)
  const { lanes } = useBotLanes(bot, false)
  const items = useBotItems(bot, undefined, false).read?.items ?? NO_ITEMS
  const [foldedGroups, setFoldedGroups] = useState<ReadonlySet<string>>(() => new Set())

  const itemByDispatch = useMemo(() => botItemsByDispatch(items), [items])
  const laneMatch = useMemo(
    () => (bot && tab ? resolveSessionBotLane(lanes, tab.entityId) : null),
    [bot, lanes, tab]
  )

  const grouped = useMemo(() => {
    if (!bot || (!laneMatch && !workers.some((worker) => itemByDispatch.has(worker.dispatchId)))) {
      return null
    }
    const groups = new Map<string, WorkerGroup>()
    for (const worker of workers) {
      const linked = itemByDispatch.get(worker.dispatchId) ?? null
      const id = linked ? `item:${linked.uid}` : laneMatch ? `lane:${laneMatch.lane.id}` : 'other'
      const title = linked
        ? `${formatBotItemNumber(linked.number)} ${linked.title}`
        : (laneMatch?.lane.name ?? t('bots.activity.workers', 'Workers'))
      let group = groups.get(id)
      if (!group) {
        group = { id, title, workers: [], needsYouCount: 0, failedCount: 0 }
        groups.set(id, group)
      }
      group.workers.push(worker)
      const running = sessionWorkerIsRunning(worker)
      const look = running ? sessionWorkerLook(worker) : null
      if (look?.group === 'needsYou') {
        group.needsYouCount += 1
      }
      if (worker.state === 'failed') {
        group.failedCount += 1
      }
    }
    return [...groups.values()]
  }, [bot, laneMatch, workers, itemByDispatch, t])

  if (!tab || workers.length === 0) {
    return null
  }
  const chatName = tab.customLabel ?? tab.label
  const origin = t('bots.activity.startedIn', 'Started in {{name}}', { name: chatName })
  const running = workers.filter(sessionWorkerIsRunning)
  const ended = workers.filter((worker) => !sessionWorkerIsRunning(worker))
  const row = (worker: OrchestrationSessionWorker): React.JSX.Element => (
    <WorkerActivityRow
      key={worker.dispatchId}
      dispatchId={worker.dispatchId}
      title={worker.title}
      dot={null}
      running={sessionWorkerIsRunning(worker)}
      origin={origin}
      coordinator={chatName}
      workspaceId={worker.worktreeId}
      worker={worker}
      canStop={canStopOrchestrationWorker(target)}
      target={target}
      onOpen={
        sessionWorkerNeverStarted(worker)
          ? undefined
          : () => openOrchestrationWorker(worker, target)
      }
    />
  )

  if (grouped && grouped.length > 0) {
    const runningCount = running.filter(
      (worker) => sessionWorkerLook(worker).group === 'working'
    ).length
    const toggleGroup = (id: string): void => {
      setFoldedGroups((current) => {
        const next = new Set(current)
        if (next.has(id)) {
          next.delete(id)
        } else {
          next.add(id)
        }
        return next
      })
    }
    return (
      <div className="scrollbar-sleek flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-2 py-3">
        <ActivitySection title={workersHeading(runningCount)}>
          {grouped.map((group) => {
            const open = !foldedGroups.has(group.id)
            return (
              <div key={group.id} className="flex flex-col gap-0.5">
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => toggleGroup(group.id)}
                  className="flex min-w-0 items-center gap-1.5 rounded-sm px-2 py-1 text-left text-xs font-medium text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
                >
                  {open ? (
                    <ChevronDown className="size-3.5 shrink-0" />
                  ) : (
                    <ChevronRight className="size-3.5 shrink-0" />
                  )}
                  <span className="min-w-0 flex-1 truncate text-foreground">{group.title}</span>
                  {group.needsYouCount > 0 ? (
                    <span
                      data-worker-group-alert="needs-you"
                      className="size-[7px] shrink-0 rounded-full bg-agent-question"
                    />
                  ) : null}
                  {group.failedCount > 0 ? (
                    <CircleX
                      data-worker-group-alert="failed"
                      className="size-3 shrink-0 text-destructive"
                    />
                  ) : null}
                  <span className="shrink-0 text-2xs tabular-nums">{group.workers.length}</span>
                </button>
                {open ? (
                  <div className="flex flex-col gap-0.5 pl-3">{group.workers.map(row)}</div>
                ) : null}
              </div>
            )
          })}
        </ActivitySection>
      </div>
    )
  }

  return (
    <div className="scrollbar-sleek flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-2 py-3">
      {running.length > 0 ? (
        <>
          <ActivitySection
            title={workersHeading(
              running.filter((worker) => sessionWorkerLook(worker).group === 'working').length
            )}
          >
            {running.map(row)}
          </ActivitySection>
          {ended.length > 0 ? (
            <ActivitySection title={t('bots.activity.completed', 'Completed')}>
              {ended.map(row)}
            </ActivitySection>
          ) : null}
        </>
      ) : (
        <ActivitySection title={workersHeading(0)}>{ended.map(row)}</ActivitySection>
      )}
    </div>
  )
}
