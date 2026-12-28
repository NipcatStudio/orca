import { readInjectedAgentSessionId } from '../../shared/agent-session/lifecycle/launch/agent-session-caller-env'
import { readCallerPaneKey } from '../../shared/agent-hook-listener/transport/agent-hook-scrub-safe-env'
import { ORCHESTRATION_WORKER_LAUNCH_PREFERENCES_RUNTIME_CAPABILITY } from '../../shared/orchestration/orchestration-runtime-capabilities'
import { isOpenBotItemStatus } from '../../shared/bots/items/bot-items'
import type { HandlerContext } from '../dispatch/dispatch'
import { readTextOrFileFlag } from '../arguments/command-body-input'
import {
  resolveCoordinatorTerminalHandle,
  resolveOrchestrationTerminalHandle
} from '../orchestration/identity/terminal-identity'
import { refuseAgentServerRoute } from '../orchestration/identity/agent-server-route'
import { isDevCliInvocation } from '../orchestration/recovery/runtime-compatibility'
import {
  createsWorktree,
  placement,
  reader,
  readItem,
  readLane,
  readWorkers,
  repoSelector
} from './inspect'
import { invalid, option, positive } from './inputs'
import { errorResult, mutate } from './receipts'
import { compatible, conflict, originalTarget, plausible, send, type Prior } from './replay'

export async function ensure(ctx: HandlerContext) {
  const versionCheckMode = 'pre_dispatch_best_effort'
  try {
    const requestId = option(ctx.flags, 'request-id')
    if (!requestId || requestId !== ctx.flags.get('request-id')) {
      invalid('Supply --request-id without surrounding whitespace')
    }
    return { requestId, versionCheckMode, ...(await run(ctx, requestId)) }
  } catch (error) {
    return { versionCheckMode, requestId: ctx.flags.get('request-id'), ...errorResult(error) }
  }
}

async function run(ctx: HandlerContext, requestId: string) {
  const { flags, client, cwd } = ctx
  const requested = option(flags, 'worktree')
  const mode = option(flags, 'mode') ?? 'auto'
  if (!['auto', 'continue', 'new'].includes(mode)) {
    invalid('Expected --mode auto, continue or new')
  }
  const body = await readTextOrFileFlag(flags, cwd, 'body', true)
  if (!body?.trim()) {
    invalid('Expected a nonblank body')
  }
  const { read } = reader(ctx)
  const expected = flags.has('expected-version') ? positive(flags, 'expected-version') : undefined
  const record = await read<Prior>('orchestration.requestShow', { request: requestId })
  if (
    record.requestId !== requestId ||
    (record.state === 'absent' && (record.method || record.receipt))
  ) {
    return conflict(record)
  }
  const prior = record.state === 'absent' ? undefined : record
  if (prior && !plausible(prior, positive(flags, 'item'), mode)) {
    return conflict(prior)
  }
  const item = await readItem(ctx, read)
  if (!prior) {
    if (!isOpenBotItemStatus(item.status) || item.closedAt != null) {
      return { outcome: 'blocked', reason: 'item_closed', status: item.status }
    }
    if (expected !== undefined && expected !== item.version) {
      return { outcome: 'blocked', reason: 'version_conflict', version: item.version }
    }
    if (item.lane?.state === 'archived') {
      return { outcome: 'blocked', reason: 'archived_lane' }
    }
  }
  const subject = option(flags, 'subject') ?? item.title
  const devMode = isDevCliInvocation()
  const number = String(item.number)
  const deliver = async (target: string) => {
    await refuseAgentServerRoute('send', ctx)
    const from = await resolveOrchestrationTerminalHandle(flags, client, 'from')
    const senderPaneKey =
      from === undefined || readInjectedAgentSessionId()
        ? undefined
        : readCallerPaneKey(process.env)
    return mutate(
      ctx,
      requestId,
      {
        from,
        senderPaneKey,
        to: `dispatch:${target}`,
        type: 'dispatch',
        subject,
        body,
        item: number,
        devMode
      },
      prior,
      target
    )
  }
  if (prior?.method === send) {
    const target = await originalTarget(prior, read).catch(() => undefined)
    if (!target || !(await compatible(ctx, read, target).catch(() => false))) {
      return conflict(prior)
    }
    return deliver(target)
  }
  if (!prior && mode !== 'new') {
    const workers = await readWorkers(item, read)
    const candidates = workers.filter((w) => w.hot || w.uncertain)
    if (candidates.length > 1 || candidates.some((w) => w.uncertain)) {
      return { outcome: 'blocked', reason: 'ambiguous_workers', candidates }
    }
    const worker = candidates[0]
    if (worker) {
      if (!(await compatible(ctx, read, worker.dispatchId, worker))) {
        return { outcome: 'blocked', reason: 'worker_constraint_mismatch', candidates }
      }
      return deliver(worker.dispatchId)
    }
    if (mode === 'continue') {
      return { outcome: 'blocked', reason: 'no_hot_worker', candidates }
    }
  }
  await refuseAgentServerRoute('worker-start', ctx)
  const lane = await readLane(item, read)
  if (!prior && lane && lane.state !== 'active') {
    return { outcome: 'blocked', reason: 'archived_lane' }
  }
  const defaults = lane?.defaults
  const repo = option(flags, 'repo') ?? repoSelector(defaults?.repoId)
  const worktree = requested ?? defaults?.worktreeSelector ?? (repo ? 'new-top-level' : undefined)
  const agent = option(flags, 'agent') ?? defaults?.agent
  const inherit = !defaults?.agent || agent === defaults.agent
  const model = option(flags, 'model') ?? (inherit ? defaults?.model : undefined)
  const effort = option(flags, 'effort') ?? (inherit ? defaults?.effort : undefined)
  const missing = [...(!worktree ? ['worktree_or_repo'] : []), ...(!agent ? ['agent'] : [])]
  if (missing.length) {
    return { outcome: 'blocked', reason: 'missing_parameters', missing }
  }
  if (
    !createsWorktree(worktree) &&
    repo &&
    (worktree === 'current' || !(await placement(read, repo, worktree)).matches)
  ) {
    return { outcome: 'blocked', reason: 'unverified_repo_worktree' }
  }
  if (model || effort) {
    const status = await read<{ capabilities?: string[] }>('status.get', {})
    if (
      !status.capabilities?.includes(ORCHESTRATION_WORKER_LAUNCH_PREFERENCES_RUNTIME_CAPABILITY)
    ) {
      return { outcome: 'blocked', reason: 'unsupported_launch_preferences' }
    }
  }
  const from = await resolveCoordinatorTerminalHandle(flags, client)
  return mutate(
    ctx,
    requestId,
    {
      from,
      origin: `bot-item:${number}`,
      spec: body,
      taskTitle: subject,
      worktree,
      repo: createsWorktree(worktree) ? repo : undefined,
      agent,
      model,
      effort,
      devMode
    },
    prior
  )
}
