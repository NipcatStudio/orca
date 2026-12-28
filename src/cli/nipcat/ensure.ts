import type { OrchestrationMutationRequestShowResult } from '../../shared/orchestration/orchestration-mutation-request'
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
import { errorResult, mutate, send, start } from './receipts'

export async function ensure(ctx: HandlerContext) {
  try {
    const requestId = option(ctx.flags, 'request-id')
    if (!requestId || requestId !== ctx.flags.get('request-id')) {
      invalid('Supply --request-id without surrounding whitespace')
    }
    return { requestId, ...(await run(ctx, requestId)) }
  } catch (error) {
    return { requestId: ctx.flags.get('request-id'), ...errorResult(error) }
  }
}

async function run(ctx: HandlerContext, requestId: string) {
  const { flags, client, cwd } = ctx
  const requested = option(flags, 'worktree')
  const selection = option(flags, 'mode') ?? 'auto'
  const mode = selection === 'auto' && createsWorktree(requested) ? 'new' : selection
  if (!['auto', 'continue', 'new'].includes(mode)) {
    invalid('Expected --mode auto, continue or new')
  }
  if (mode === 'continue' && createsWorktree(requested)) {
    invalid('Cannot continue a worker in a new worktree')
  }
  const body = await readTextOrFileFlag(flags, cwd, 'body', true)
  if (!body?.trim()) {
    invalid('Expected a nonblank body')
  }
  const { read } = reader(ctx)
  const item = await readItem(ctx, read)
  if (!isOpenBotItemStatus(item.status) || item.closedAt != null) {
    return { outcome: 'blocked', reason: 'item_closed', status: item.status }
  }
  if (flags.has('expected-version') && positive(flags, 'expected-version') !== item.version) {
    return { outcome: 'blocked', reason: 'version_conflict', version: item.version }
  }
  if (item.lane?.state === 'archived') {
    return { outcome: 'blocked', reason: 'archived_lane' }
  }
  const subject = option(flags, 'subject') ?? item.title
  const devMode = isDevCliInvocation()
  const number = String(item.number)
  // A start can add a hot link before its reply arrives. Pin retries to the recorded method,
  // then let the host verify the payload and caller instead of trusting a cached success.
  const prior = await read<OrchestrationMutationRequestShowResult>('orchestration.requestShow', {
    request: requestId
  })
  const replay = prior.state !== 'absent'
  if (
    prior.requestId !== requestId ||
    (replay && prior.method !== start && prior.method !== send) ||
    (mode === 'new' && prior.method === send) ||
    (mode === 'continue' && prior.method === start)
  ) {
    return { outcome: 'blocked', reason: 'request_mismatch' }
  }
  if (mode !== 'new' && prior.method !== start) {
    const workers = await readWorkers(item, read)
    const candidates = workers.filter((w) => w.hot || w.uncertain)
    if (candidates.length > 1 || candidates.some((w) => w.uncertain)) {
      return { outcome: 'blocked', reason: 'ambiguous_workers', candidates }
    }
    const worker = candidates[0]
    if (worker) {
      const receipt = prior.receipt
      let target = worker.dispatchId
      if (
        prior.method === send &&
        receipt &&
        typeof receipt === 'object' &&
        'followUpOf' in receipt
      ) {
        if (
          !('dispatchId' in receipt) ||
          receipt.dispatchId !== worker.dispatchId ||
          typeof receipt.followUpOf !== 'string' ||
          !receipt.followUpOf
        ) {
          return { outcome: 'blocked', reason: 'request_mismatch' }
        }
        target = receipt.followUpOf
      }
      await refuseAgentServerRoute('send', ctx)
      const from = await resolveOrchestrationTerminalHandle(flags, client, 'from')
      return mutate(
        ctx,
        requestId,
        { from, to: `dispatch:${target}`, type: 'dispatch', subject, body, item: number, devMode },
        target
      )
    }
    if (mode === 'continue' || prior.method === send) {
      return { outcome: 'blocked', reason: 'no_hot_worker', candidates }
    }
  }
  await refuseAgentServerRoute('worker-start', ctx)
  const lane = await readLane(item, read)
  if (lane && lane.state !== 'active') {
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
  return mutate(ctx, requestId, {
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
  })
}
