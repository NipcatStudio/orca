import type { BotLaneView } from '../../shared/bots/bot-lanes'
import {
  botItemLinksOnePerChain,
  type BotItem,
  type BotItemLinkView
} from '../../shared/bots/items/bot-items'
import type { Repo } from '../../shared/repository/repo-types'
import type { RuntimeWorktreeRecord } from '../../shared/worktree/catalog/runtime-worktree-contracts'
import { callerChat } from '../automations/automation-caller-chat'
import type { HandlerContext } from '../dispatch/dispatch'
import type { WorkerShowResult } from '#shared/orchestration/workers/orchestration-worker-view-results'
import { RuntimeClientError } from '../runtime/connection/types'
import { invalid, option, positive } from './inputs'

export type Read = <T>(method: string, params: object) => Promise<T>
type Link = Extract<BotItemLinkView, { kind: 'dispatch' }>

export function reader({ client }: HandlerContext) {
  let rpcCount = 0
  const start = performance.now()
  const read: Read = async <T>(method: string, params: object) => {
    rpcCount++
    return (await client.call<T>(method, params)).result
  }
  return { read, stats: () => ({ elapsedMs: Math.round(performance.now() - start), rpcCount }) }
}

export async function readItem(ctx: HandlerContext, read: Read) {
  const number = positive(ctx.flags, 'item')
  const { item } = await read<{ item: BotItem }>('bots.items.show', {
    ...callerChat(),
    item: String(number)
  })
  if (
    !item ||
    item.number !== number ||
    !item.owner?.botId ||
    !Array.isArray(item.links) ||
    !Number.isSafeInteger(item.version)
  ) {
    throw new RuntimeClientError('invalid_item', 'Missing or inconsistent item record')
  }
  const bot = option(ctx.flags, 'bot')
  if (bot && bot !== item.owner.botId && bot.toLowerCase() !== item.owner.name?.toLowerCase()) {
    invalid('Item belongs to another bot')
  }
  const slug = option(ctx.flags, 'lane')
  if (slug && item.lane?.slug !== slug) {
    invalid('Item does not belong to the requested lane')
  }
  return item
}

export async function readLane(item: BotItem, read: Read) {
  if (!item.lane) {
    return null
  }
  const { lanes } = await read<{ lanes: BotLaneView[] }>('bots.lanes', {
    ...callerChat(),
    botId: item.owner.botId
  })
  const lane = lanes.find((entry) => entry.id === item.lane?.id && entry.botId === item.owner.botId)
  if (!lane || lane.slug !== item.lane.slug) {
    throw new RuntimeClientError('lane_mismatch', 'Cannot confirm item lane')
  }
  const { id, slug, name, state, defaults } = lane
  return { id, slug, name, state, defaults: defaults ?? {} }
}

export function workerSettings(view: WorkerShowResult) {
  const options = view.worker.startOptions as
    | {
        agent?: string
        launch?: { effective?: { agent?: string; model?: string; effort?: string } }
      }
    | undefined
  const effective = options?.launch?.effective
  return {
    agent: effective?.agent ?? options?.agent,
    model: view.projection?.provider?.model ?? effective?.model,
    effort: effective?.effort,
    worktreeId: view.worker.worktreeId
  }
}

async function worker(link: Link, read: Read) {
  const dispatchId = link.latest ?? link.ref
  const basic = { dispatchId, state: link.state, agent: link.agent }
  if (link.neverStarted || link.state === 'missing' || link.state === 'stopped') {
    return { ...basic, hot: false, uncertain: false }
  }
  if (link.state === 'unknown' || !dispatchId) {
    return { ...basic, hot: false, uncertain: true }
  }
  const view = await read<WorkerShowResult>('orchestration.workerShow', {
    dispatch: dispatchId
  }).catch((error: unknown) => {
    if (error instanceof RuntimeClientError) {
      return { error: error.code }
    }
    throw error
  })
  if ('error' in view) {
    return { ...basic, hot: false, uncertain: true, error: view.error }
  }
  const terminalState = view.projection?.resource?.terminalState
  const liveness = view.projection?.liveness.verdict
  const active = link.state === 'working'
  const stale = view.dispatch?.id !== dispatchId || view.dispatch.followedBy || view.handedOnTo
  const consistent = active
    ? view.worker.state === 'ready' && view.dispatch?.status === 'dispatched'
    : (link.state === 'completed' && view.worker.state === 'succeeded') ||
      (link.state === 'failed' && view.worker.state === 'failed')
  const hot = Boolean(
    !stale &&
    consistent &&
    !view.server &&
    liveness === 'live' &&
    (!terminalState || ['active', 'retained', 'reclaimable'].includes(terminalState))
  )
  const uncertain = Boolean(
    stale || (!hot && (active || (liveness !== 'exited' && terminalState !== 'released')))
  )
  const settings = workerSettings(view)
  return {
    ...basic,
    ...settings,
    agent: settings.agent ?? link.agent,
    hot,
    uncertain,
    workerState: view.worker.state,
    terminalState,
    liveness
  }
}

export async function readWorkers(item: BotItem, read: Read) {
  const links = botItemLinksOnePerChain(item.links).filter((l): l is Link => l.kind === 'dispatch')
  const workers = []
  for (let i = 0; i < links.length; i += 6) {
    workers.push(...(await Promise.all(links.slice(i, i + 6).map((link) => worker(link, read)))))
  }
  return workers
}

export function repoSelector(id?: string) {
  return id && !id.startsWith('id:') ? `id:${id}` : id
}

export function createsWorktree(selector?: string) {
  return selector === 'new-child' || selector === 'new-top-level'
}

export async function placement(read: Read, repo?: string, worktree?: string) {
  const [project, workspace] = await Promise.all([
    repo ? read<{ repo: Repo }>('repo.show', { repo }).then((r) => r.repo) : undefined,
    worktree && !createsWorktree(worktree) && worktree !== 'current'
      ? read<{ worktree: RuntimeWorktreeRecord }>('worktree.show', {
          worktree,
          matchFolderWorkspaces: true
        }).then((r) => r.worktree)
      : undefined
  ])
  return {
    repo: project ? { id: project.id, name: project.displayName } : null,
    worktree: workspace
      ? { id: workspace.id, repoId: workspace.repoId, branch: workspace.branch }
      : null,
    matches: project && workspace ? project.id === workspace.repoId : null
  }
}

export async function inspect(ctx: HandlerContext) {
  const { read, stats } = reader(ctx)
  const item = await readItem(ctx, read)
  const [lane, workers] = await Promise.all([readLane(item, read), readWorkers(item, read)])
  const defaults = lane?.defaults
  const match = await placement(
    read,
    repoSelector(defaults?.repoId),
    defaults?.worktreeSelector
  ).catch((error: unknown) => {
    if (error instanceof RuntimeClientError) {
      return { error: error.code }
    }
    throw error
  })
  return {
    item: {
      number: item.number,
      title: item.title,
      version: item.version,
      status: item.status,
      owner: item.owner,
      laneId: lane?.id ?? null,
      unanswered: Boolean(item.waitingAsk || item.question || item.status === 'needs_you')
    },
    lane,
    workers,
    hotWorkers: workers.filter((w) => w.hot).map((w) => w.dispatchId),
    placement: match,
    ...stats()
  }
}
