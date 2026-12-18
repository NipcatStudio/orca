import type { PluginChangeEvent } from '../../shared/plugins/events/plugin-change-event'
import type { DiscoveredPlugin, ValidDiscoveredPlugin } from '../plugins/discovery/plugin-discovery'
import type { PluginWorkerHandle } from '../plugins/workers/parent-process/plugin-host-process-types'

/** The parts of `PluginService` a channel install needs; absent in a host with no plugins. */
export type LocalChannelPluginHost = {
  getDiscovered(): readonly DiscoveredPlugin[]
  isApprovedPlugin(plugin: ValidDiscoveredPlugin): boolean
  onChanged(listener: (event: PluginChangeEvent) => void): () => void
  findApprovedPlugin(pluginKey: string): ValidDiscoveredPlugin | null
  workerState(pluginKey: string): { state: string }
  eventDelivery: {
    ensureWorker(plugin: ValidDiscoveredPlugin): Promise<PluginWorkerHandle>
  }
  captureLog(pluginKey: string): (level: 'info' | 'warn' | 'error', line: string) => void
}
