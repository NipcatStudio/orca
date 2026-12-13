// Reaching a channel plugin's worker: the host calls in (status, replies, seam events) and the worker
// answers. Kept apart from the install so its wiring stays about which channel is mounted where.
import {
  PLUGIN_CHANNEL_WORKER_CALL_TIMEOUT_MS,
  type PluginChannelWorkerMethod
} from '../../shared/plugins/workers/plugin-channel-worker-protocol'
import type { ValidDiscoveredPlugin } from '../plugins/discovery/plugin-discovery'
import type { PluginWorkerHandle } from '../plugins/workers/parent-process/plugin-host-process-types'

export type ChannelWorkerOwner = {
  findApprovedPlugin(pluginKey: string): ValidDiscoveredPlugin | null
  workerState(pluginKey: string): { state: string }
  eventDelivery: { ensureWorker(plugin: ValidDiscoveredPlugin): Promise<PluginWorkerHandle> }
  captureLog(pluginKey: string): (level: 'info' | 'warn' | 'error', line: string) => void
}

export type ChannelWorkerCalls = {
  /** Awaits the worker's answer; the worker starts if it is not running (a user-facing call). */
  call(
    pluginKey: string,
    method: PluginChannelWorkerMethod,
    source: string,
    params: unknown
  ): Promise<unknown>
  /** A running worker hears it now; a stopped one catches up on activate, so nothing throws. */
  notify(
    pluginKey: string,
    method: PluginChannelWorkerMethod,
    source: string,
    params: unknown
  ): void
}

export function pluginChannelWorkerCalls(owner: ChannelWorkerOwner): ChannelWorkerCalls {
  const running = (pluginKey: string) => {
    const plugin = owner.findApprovedPlugin(pluginKey)
    return plugin && owner.workerState(pluginKey).state === 'running' ? plugin : null
  }
  return {
    async call(pluginKey, method, source, params) {
      const plugin = owner.findApprovedPlugin(pluginKey)
      if (!plugin) {
        throw new Error('the plugin is no longer enabled')
      }
      const handle = await owner.eventDelivery.ensureWorker(plugin)
      return await handle.requestChannel({
        method,
        source,
        params,
        timeoutMs: PLUGIN_CHANNEL_WORKER_CALL_TIMEOUT_MS
      })
    },
    notify(pluginKey, method, source, params) {
      const plugin = running(pluginKey)
      if (!plugin) {
        return
      }
      void owner.eventDelivery
        .ensureWorker(plugin)
        .then((handle) =>
          handle.requestChannel({
            method,
            source,
            params,
            timeoutMs: PLUGIN_CHANNEL_WORKER_CALL_TIMEOUT_MS
          })
        )
        .catch((error: unknown) => {
          owner.captureLog(pluginKey)(
            'warn',
            `channel ${method} failed: ${error instanceof Error ? error.message : String(error)}`
          )
        })
    }
  }
}
