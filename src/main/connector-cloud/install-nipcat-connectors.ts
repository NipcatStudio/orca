import { join } from 'node:path'
import type { Store } from '../persistence/loading-store/store'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { runtimeConversationHost } from '../external-conversations/external-conversation-runtime-host'
import { GeminiWebConnector } from '../gemini-web-connector/gemini-web-connector'
import { LocalBridgeConnector } from '../local-bridge-connector/local-bridge-connector'
import {
  runtimeBridgeItemsProvider,
  runtimeBridgeLanesProvider
} from './local-bridge-runtime-providers'

export type InstallNipcatConnectorsOptions = {
  runtime: OrcaRuntimeService
  store: Store
  userDataPath: string
  isFenced: () => boolean
}

/**
 * Single Nipcat entry point for mounting local-only connectors (LocalBridgeConnector + GeminiWebConnector)
 * so upstream `connector-host-install.ts` stays at a one-line hook.
 */
export function installNipcatConnectors({
  runtime,
  store,
  userDataPath,
  isFenced
}: InstallNipcatConnectorsOptions): () => void {
  const stops: (() => void)[] = []
  let localBridge: LocalBridgeConnector | null = null

  if (process.env.ORCA_BRIDGE_DISABLED !== '1') {
    localBridge = new LocalBridgeConnector({
      stateDir: join(userDataPath, 'local-bridge-tickets'),
      isFenced,
      botsEnabled: () => runtime.parts.bots.records.enabled(),
      listBots: () => store.getBots(),
      roster: () => runtime.parts.bots.records.roster(),
      listLanes: runtimeBridgeLanesProvider(runtime),
      items: runtimeBridgeItemsProvider(runtime),
      getSeam: () => runtime.parts.bots.getExternalConversationSeam(),
      getConversationHost: () => runtimeConversationHost(runtime)
    })
    runtime.setLocalBridgeConnector(localBridge)
    stops.push(() => {
      runtime.setLocalBridgeConnector(null)
      localBridge?.stop()
    })
    void localBridge.start()
  }

  if (localBridge && process.env.ORCA_GEMINI_WEB_DISABLED !== '1') {
    const geminiWeb = new GeminiWebConnector({
      stateDir: join(userDataPath, 'gemini-web-connector'),
      bridge: localBridge,
      botsEnabled: () => runtime.parts.bots.records.enabled(),
      botCount: () => store.getBots().length
    })
    runtime.setGeminiWebConnector(geminiWeb)
    stops.push(() => {
      runtime.setGeminiWebConnector(null)
      geminiWeb.stop()
    })
    void geminiWeb.start()
  }

  return () => {
    for (const stop of stops.splice(0).toReversed()) {
      stop()
    }
  }
}
