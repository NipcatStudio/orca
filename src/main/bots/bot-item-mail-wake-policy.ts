import { botItemOpenWork } from '#shared/bots/items/bot-item-open-work'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import type { BotItemMail, BotItemRecord } from './items/bot-items-schema'

/** True when an owner's change answers or replies on a `Needs you` item, requiring 0ms delivery. */
export function isBotItemNeedsYouReply(changes: BotItemMail['changes']): boolean {
  const ownerCommentedUids = new Set(
    changes.flatMap(({ event, item }) =>
      event.kind === 'commented' && event.actor.kind === 'owner' ? [item.uid] : []
    )
  )
  return changes.some(({ event, item }) => {
    if (event.actor.kind !== 'owner') {
      return false
    }
    if (event.kind === 'commented') {
      return (
        typeof event.data.answers === 'string' || typeof event.data.askedInConversation === 'string'
      )
    }
    return (
      event.kind === 'status' &&
      event.data.from === 'needs_you' &&
      event.data.to === 'working' &&
      ownerCommentedUids.has(item.uid)
    )
  })
}

function isPureTerminalCloseBatch(changes: BotItemMail['changes']): boolean {
  return (
    changes.length > 0 &&
    changes.every(
      ({ event }) =>
        event.kind === 'status' && (event.data.to === 'done' || event.data.to === 'canceled')
    )
  )
}

async function hasLiveLinkedWorkers(
  runtime: OrcaRuntimeService,
  items: readonly BotItemRecord[]
): Promise<boolean> {
  const db = runtime.parts.orchestration.getOrchestrationDb?.()
  if (!db?.dispatchLookup.hasAnyDispatchContexts()) {
    return false
  }
  try {
    if (typeof runtime.parts.bots.botItems?.views === 'function') {
      const views = await runtime.parts.bots.botItems.views(items, true)
      return views.some((view) => botItemOpenWork(view.links).workers.length > 0)
    }
    const opened = runtime.parts.bots.botItems?.openedStore?.()
    if (!opened) {
      return false
    }
    const uids = items.map((item) => item.uid)
    const links = Object.values((await opened.viewRows(uids)).links).flat()
    return links.some((link) => {
      if (link.kind !== 'dispatch') {
        return false
      }
      const dispatch = db.dispatches.getDispatchContextById(link.ref)
      if (!dispatch) {
        return false
      }
      if (dispatch.status === 'pending' || dispatch.status === 'dispatched') {
        return true
      }
      const task = db.tasks.getTask(dispatch.task_id)
      return task?.status === 'dispatched' || task?.status === 'blocked'
    })
  } catch {
    // Fail closed (wake the lane) if worker liveness cannot be verified while dispatches exist.
    return true
  }
}

/** Suppresses empty LLM wakes for pure terminal closes (`done` / `canceled`) only when no active
 *  worker remains on the closed items; wakes normally whenever an orphan worker must be stopped. */
export async function shouldSkipTerminalCloseItemMail(
  runtime: OrcaRuntimeService,
  owed: BotItemMail,
  hasLaneHandoff: boolean
): Promise<boolean> {
  if (hasLaneHandoff || !isPureTerminalCloseBatch(owed.changes)) {
    return false
  }
  const uniqueItems = [...new Map(owed.changes.map(({ item }) => [item.uid, item])).values()]
  return !(await hasLiveLinkedWorkers(runtime, uniqueItems))
}
