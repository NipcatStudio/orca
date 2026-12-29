import type { OrchestrationMutationRequestShowResult } from '../../shared/orchestration/orchestration-mutation-request'
import type { WorkerShowResult } from '#shared/orchestration/workers/orchestration-worker-view-results'
import type { HandlerContext } from '../dispatch/dispatch'
import { getRequiredWorktreeSelector } from '../workspace-selection/workspace-selector'
import { option } from './inputs'
import { createsWorktree, placement, workerSettings, type Read } from './inspect'

type RecordView = {
  dispatchId?: string
  taskId?: string
  accepted?: { dispatchId?: string; taskId?: string }
  linkedItem?: { number?: number }
  followUpOf?: string
  mutation?: { requestId?: string; replayed?: boolean }
  message?: { id?: string; to_handle?: string }
  relay?: { dispatchId?: string; messageId?: string }
}

export const start = 'orchestration.workerStart'
export const send = 'orchestration.send'
export type Prior = OrchestrationMutationRequestShowResult

export function describe(record: Prior) {
  const receipt = record.receipt as RecordView | undefined
  const ids = record.state === 'pending' ? receipt?.accepted : receipt
  return {
    method: record.method,
    state: record.state,
    dispatchId: ids?.dispatchId ?? receipt?.relay?.dispatchId,
    taskId: ids?.taskId,
    linkedItem: receipt?.linkedItem?.number,
    followUpOf: receipt?.followUpOf,
    messageId: receipt?.message?.id ?? receipt?.relay?.messageId
  }
}

export function conflict(record: Prior) {
  return {
    outcome: 'outcome_unknown',
    reason: 'unverified_receipt',
    conflictingReceipt: describe(record)
  }
}

const validId = (id: unknown): id is string => typeof id === 'string' && !!id.trim()

export function plausible(record: Prior, number: number, mode: string) {
  const { method, state, dispatchId, taskId, linkedItem, messageId } = describe(record)
  if (
    (linkedItem !== undefined && linkedItem !== number) ||
    (method !== start && method !== send) ||
    (mode === 'new' && method !== start) ||
    (mode === 'continue' && method !== send)
  ) {
    return false
  }
  if (state === 'pending') {
    return validId(dispatchId) && validId(taskId)
  }
  if (state !== 'completed') {
    return false
  }
  const mutation = (record.receipt as RecordView | undefined)?.mutation
  if (mutation && mutation.requestId !== record.requestId) {
    return false
  }
  if (method === send && validId(messageId)) {
    return true
  }
  return validId(dispatchId) && validId(taskId) && linkedItem === number
}

// Only the host compares the canonical payload, including the authenticated caller.
export function verifiedReplay(prior: Prior, result: unknown) {
  const replay = result as RecordView | undefined
  const before = describe(prior)
  const after = describe({ ...prior, state: 'completed', receipt: result })
  return (
    replay?.mutation?.replayed === true &&
    replay.mutation.requestId === prior.requestId &&
    (!before.dispatchId || before.dispatchId === after.dispatchId) &&
    (!before.taskId || before.taskId === after.taskId) &&
    (!before.messageId || before.messageId === after.messageId) &&
    (!before.followUpOf || before.followUpOf === after.followUpOf) &&
    (!before.linkedItem || before.linkedItem === after.linkedItem)
  )
}

export async function originalTarget(prior: Prior, read: Read) {
  const { dispatchId, taskId, followUpOf } = describe(prior)
  if (prior.state === 'pending') {
    const view = await read<WorkerShowResult>('orchestration.workerShow', { dispatch: dispatchId })
    const dispatch = view.dispatch
    return dispatch &&
      dispatch.id === dispatchId &&
      dispatch.taskId === taskId &&
      validId(dispatch.followUpOf)
      ? dispatch.followUpOf
      : undefined
  }
  const receipt = prior.receipt as RecordView
  const to = receipt.message?.to_handle
  if (validId(to) && to.startsWith('dispatch:')) {
    return to.slice('dispatch:'.length)
  }
  return validId(followUpOf) ? followUpOf : receipt.relay?.dispatchId
}

type Settings = Partial<ReturnType<typeof workerSettings>>
export async function compatible(
  ctx: HandlerContext,
  read: Read,
  dispatchId: string,
  settings?: Settings
) {
  const { flags, cwd, client } = ctx
  const worktree = option(flags, 'worktree')
  const repo = option(flags, 'repo')
  const keys = ['agent', 'model', 'effort'] as const
  if (!worktree && !repo && !keys.some((k) => flags.has(k))) {
    return true
  }
  if (createsWorktree(worktree)) {
    return false
  }
  if (!settings) {
    const view = await read<WorkerShowResult>('orchestration.workerShow', { dispatch: dispatchId })
    if (view.dispatch?.id !== dispatchId) {
      return false
    }
    settings = workerSettings(view)
  }
  for (const key of keys) {
    if (flags.has(key) && option(flags, key) !== settings[key]) {
      return false
    }
  }
  if (!repo && !worktree) {
    return true
  }
  if (!settings.worktreeId) {
    return false
  }
  const selector = worktree
    ? await getRequiredWorktreeSelector(flags, 'worktree', cwd, client)
    : `id:${settings.worktreeId}`
  const match = await placement(read, repo, selector)
  return match.worktree?.id === settings.worktreeId && (!repo || match.matches === true)
}
