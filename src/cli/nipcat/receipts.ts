import type { HandlerContext } from '../dispatch/dispatch'
import {
  isReplyLost,
  isRequestUnsent,
  hasNoEffects
} from '../runtime/connection/client-error-recovery'
import { RuntimeClientError, type RuntimeCallOptions } from '../runtime/connection/types'
import { reconcileWorkerStartTimeout } from '../orchestration/workers/worker-start-timeout'
import type { WorkerStartAgentReceipt } from '../orchestration/workers/worker-start-agent-view'
import type { OrchestrationSendResult } from '../orchestration/messages/send-interrupt-options'

import { conflict, describe, send, start, verifiedReplay, type Prior } from './replay'
type Receipt = WorkerStartAgentReceipt | OrchestrationSendResult

function interpret(result: Receipt, target?: string) {
  if ('state' in result && result.dispatchId) {
    const { state, dispatchId, taskId, failedStage, lastError, warning, linkedItem } = result
    const outcome =
      state === 'ready'
        ? target
          ? 'delivery' in result && result.delivery === 'started_fresh'
            ? 'started_fresh'
            : 'continued'
          : 'dispatched'
        : state === 'starting'
          ? 'accepted_not_ready'
          : state === 'failed'
            ? 'failed'
            : state === 'blocked'
              ? 'blocked'
              : 'outcome_unknown'
    return {
      outcome,
      state,
      dispatchId,
      taskId,
      stage: result.stage,
      blockedReason: result.blockedReason,
      readyBy: result.readyBy,
      workerOutcome: 'workerOutcome' in result ? result.workerOutcome : undefined,
      failedStage,
      lastError,
      warning,
      linkedItem: linkedItem?.number,
      ...('delivery' in result ? { delivery: result.delivery, followUpOf: result.followUpOf } : {})
    }
  }
  if (target) {
    if ('lifecycle' in result && result.lifecycle?.action === 'rejected') {
      return { outcome: 'blocked', reason: result.lifecycle.code }
    }
    if ('message' in result && result.message.id) {
      return { outcome: 'continued', dispatchId: target, messageId: result.message.id }
    }
    if ('relay' in result && result.relay.accepted) {
      return {
        outcome: 'continued',
        dispatchId: result.relay.dispatchId,
        messageId: result.relay.messageId
      }
    }
  }
  return { outcome: 'outcome_unknown', reason: 'unrecognized_receipt' }
}

export function errorResult(error: unknown, writing = false) {
  if (!(error instanceof RuntimeClientError)) {
    return { outcome: writing ? 'outcome_unknown' : 'failed', reason: 'unexpected_error' }
  }
  const { code, data } = error
  const dispatchId =
    data && typeof data === 'object' && 'dispatchId' in data && typeof data.dispatchId === 'string'
      ? data.dispatchId
      : undefined
  const uncertain =
    writing &&
    !isRequestUnsent(error) &&
    !hasNoEffects(data) &&
    (isReplyLost(error) ||
      [
        'remote_runtime_unavailable',
        'runtime_unavailable',
        'invalid_runtime_response',
        'request_pending',
        'operation_unknown'
      ].includes(code))
  const refusal =
    hasNoEffects(data) ||
    [
      'item_closed',
      'not_found',
      'invalid_argument',
      'request_mismatch',
      'forbidden',
      'not_owner',
      'agent_unconfigured',
      'no_active_sender_terminal',
      'selector_not_found',
      'selector_ambiguous',
      'lane_mismatch',
      'invalid_item'
    ].includes(error.code)
  const outcome = uncertain
    ? dispatchId
      ? 'accepted_not_ready'
      : 'outcome_unknown'
    : refusal
      ? 'blocked'
      : 'failed'
  return { outcome, reason: error.code, dispatchId, message: error.message }
}

async function lostReply(
  ctx: HandlerContext,
  requestId: string,
  error: RuntimeClientError,
  target?: string
) {
  // requestShow cannot attest to the caller or payload. Never promote its result to success.
  if (
    !target &&
    error.data &&
    typeof error.data === 'object' &&
    'orchestrationRequestId' in error.data &&
    error.data.orchestrationRequestId === requestId
  ) {
    let seen: Prior | undefined
    const { client } = ctx
    await reconcileWorkerStartTimeout(
      {
        isRemote: client.isRemote,
        environmentSelector: client.environmentSelector,
        call: async <T>(method: string, params?: unknown, options?: RuntimeCallOptions) => {
          const response = await client.call<T>(method, params, options)
          seen = response.result as Prior
          return response
        }
      },
      ctx.flags,
      error
    ).catch(() => undefined)
    if (seen) {
      return conflict(seen)
    }
  }
  const result = await ctx.client
    .call<Prior>('orchestration.requestShow', { request: requestId }, { timeoutMs: 5000 })
    .catch(() => undefined)
  return result ? conflict(result.result) : { outcome: 'outcome_unknown', reason: error.code }
}

export async function mutate(
  ctx: HandlerContext,
  requestId: string,
  params: object,
  prior?: Prior,
  target?: string
) {
  try {
    const { result } = await ctx.client.call<Receipt>(target ? send : start, params, {
      orchestrationRequestId: requestId
    })
    if (prior && !verifiedReplay(prior, result)) {
      return conflict(prior)
    }
    if (
      'state' in result &&
      ((result.linkedItem && result.linkedItem.number !== Number(ctx.flags.get('item'))) ||
        ('followUpOf' in result && result.followUpOf !== target))
    ) {
      return conflict({
        requestId,
        method: target ? send : start,
        state: 'completed',
        receipt: result,
        interpretation: ''
      })
    }
    return interpret(result, target)
  } catch (error) {
    if (prior) {
      const { dispatchId, taskId } = describe(prior)
      if (
        prior.state === 'pending' &&
        error instanceof RuntimeClientError &&
        error.code === 'operation_unknown' &&
        error.data &&
        typeof error.data === 'object' &&
        'requestId' in error.data &&
        error.data.requestId === requestId &&
        'dispatchId' in error.data &&
        error.data.dispatchId === dispatchId
      ) {
        return { outcome: 'accepted_not_ready', dispatchId, taskId }
      }
      return conflict(prior)
    }
    if (
      isReplyLost(error) ||
      (error instanceof RuntimeClientError && error.code === 'remote_runtime_unavailable')
    ) {
      return lostReply(ctx, requestId, error, target)
    }
    return errorResult(error, true)
  }
}
