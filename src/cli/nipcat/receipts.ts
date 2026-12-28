import type { HandlerContext } from '../dispatch/dispatch'
import {
  isReplyLost,
  isRequestUnsent,
  hasNoEffects
} from '../runtime/connection/client-error-recovery'
import { RuntimeClientError } from '../runtime/connection/types'
import { reconcileWorkerStartTimeout } from '../orchestration/workers/worker-start-timeout'
import type { WorkerStartAgentReceipt } from '../orchestration/workers/worker-start-agent-view'
import type { OrchestrationSendResult } from '../orchestration/messages/send-interrupt-options'

export const start = 'orchestration.workerStart'
export const send = 'orchestration.send'
type Receipt = WorkerStartAgentReceipt | OrchestrationSendResult

function interpret(result: Receipt, target?: string) {
  if ('state' in result && result.dispatchId) {
    const { state, dispatchId, taskId, failedStage, lastError, warning, linkedItem } = result
    const outcome =
      state === 'ready'
        ? target
          ? 'continued'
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

export async function mutate(
  ctx: HandlerContext,
  requestId: string,
  params: object,
  target?: string
) {
  const { client, flags } = ctx
  try {
    const response = await client
      .call<Receipt>(target ? send : start, params, {
        orchestrationRequestId: requestId
      })
      .catch(async (error: unknown) => {
        if (!target) {
          const recovered = await reconcileWorkerStartTimeout(client, flags, error)
          if (recovered) {
            return recovered
          }
        }
        throw error
      })
    return interpret(response.result, target)
  } catch (error) {
    return errorResult(error, true)
  }
}
