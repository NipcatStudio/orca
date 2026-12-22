import {
  pluginError,
  pluginFailure,
  pluginResult,
  type PluginEnvelope,
  type PluginRequest
} from '../../../../shared/plugins/frames/plugin-protocol'
import {
  pluginChannelWorkerCallParamsSchema,
  type PluginChannelWorkerHandler
} from '../../../../shared/plugins/workers/plugin-channel-worker-protocol'
import { toWorkerErrorMessage } from './plugin-host-call-errors'

/** Answers one `channel.call`: the worker's registered handler for that provider method. */
export async function answerPluginChannelCall(input: {
  request: PluginRequest
  send: (message: PluginEnvelope) => void
  handlers: ReadonlyMap<string, PluginChannelWorkerHandler>
  runWithSignal: <T>(id: number, run: (signal: AbortSignal) => Promise<T> | T) => Promise<T>
}): Promise<void> {
  const { request, send, handlers, runWithSignal } = input
  const parsed = pluginChannelWorkerCallParamsSchema.safeParse(request.params)
  const handler = parsed.success ? handlers.get(parsed.data.method) : undefined
  if (!parsed.success || !handler) {
    const method = parsed.success ? parsed.data.method : '(invalid)'
    send(
      pluginFailure(
        request.id,
        pluginError('unknown_method', `no channel handler registered for ${method}`)
      )
    )
    return
  }
  try {
    const { source, params } = parsed.data
    send(
      pluginResult(
        request.id,
        await runWithSignal(request.id, (signal) => handler(params, { source, signal }))
      )
    )
  } catch (error) {
    send(pluginFailure(request.id, pluginError('action_failed', toWorkerErrorMessage(error))))
  }
}
