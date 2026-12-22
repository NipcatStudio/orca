import { canMoveBotItem } from '#shared/bots/bot-item-lane-move'
import { orchestrationReader } from '../runtime/orchestration/db/reader-worker/orchestration-reader-client'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { itemDispatchIds } from './items/bot-item-dispatch-facts'
import { BotItemError } from './items/bot-item-error'
import { readLinkedWorkerPrintsOffThread } from './items/bot-items-linked-worker-keep-queue'
import type { BotItemLinkRecord, BotItemRecord } from './items/bot-items-schema'

function busy(): never {
  throw new BotItemError('invalid_argument', 'Only open items without active work can move.')
}

/** Validate synchronously at the ordered item-write enqueue or the inbox insert, never across an await. */
export async function laneMoveAdmission(
  runtime: OrcaRuntimeService,
  item: BotItemRecord,
  links: BotItemLinkRecord[]
): Promise<() => void> {
  const db = runtime.parts.orchestration.getOrchestrationDb()
  const join = runtime.parts.bots.botItems.join
  const origins = itemDispatchIds(db, item.uid)
  const refs = [
    ...new Set([
      ...origins,
      ...links.flatMap((link) => (link.kind === 'dispatch' ? [link.ref] : []))
    ])
  ]
  const unchanged = join.workersUnchangedSinceNow()
  const rows = refs.length
    ? await orchestrationReader().read(db, 'workerLineageRows', { dispatchIds: refs })
    : null
  const latest = [...(rows?.lineages.values() ?? [])].map(({ latest, resource }) => ({
    dispatchId: latest.id,
    resourceId: resource?.id ?? null
  }))
  const ends = [...new Set(latest.map((row) => row.dispatchId))]
  const watched = [...refs, ...ends]
  const fingerprint = async () => {
    const prints = await readLinkedWorkerPrintsOffThread(db, latest)
    if (prints.size !== ends.length || [...prints.values()].some((row) => row.hasFollowUp)) {
      busy()
    }
    return JSON.stringify([...prints])
  }
  const before = await fingerprint()
  const workers = await join.readLinkedWorkers(refs, { pullRequests: false, includeReports: false })
  if (before !== (await fingerprint())) {
    busy()
  }
  // A follow-up writes a new ID, not its predecessor. Only indexed existence probes at the fence.
  const continued = () =>
    ends.length > 0 &&
    db.db
      .prepare(`SELECT 1 FROM dispatch_contexts
    WHERE follow_up_of_dispatch_id IN (SELECT value FROM json_each(?)) LIMIT 1`)
      .get(JSON.stringify(ends))
  const views = refs.map((ref) =>
    join.linkView({ kind: 'dispatch', ref, itemUid: item.uid, addedEvent: 0 }, workers.get(ref))
  )
  const waits = links.filter((link) => link.kind === 'automation')
  const assertIdle = () => {
    if (
      runtime.parts.orchestration.getOrchestrationDb() !== db ||
      !unchanged(watched) ||
      continued() ||
      JSON.stringify(origins) !== JSON.stringify(itemDispatchIds(db, item.uid)) ||
      !canMoveBotItem({
        status: item.status,
        links: [...views, ...waits.map((link) => join.linkView(link, undefined))]
      })
    ) {
      busy()
    }
  }
  assertIdle()
  return assertIdle
}
