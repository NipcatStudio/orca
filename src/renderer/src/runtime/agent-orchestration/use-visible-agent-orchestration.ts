import { useCallback, useSyncExternalStore } from 'react'
import { useAppStore } from '@/store'
import { subscribeAppStoreKeys, type AppStoreKey } from '@/store/use-app-store-keys'
import { workspaceOwnerKeys } from '@/lib/workspace/ownership/worktree-runtime-owner-state'
import {
  SEAM_SCOPED_TAB_RECORD_FIELDS,
  SEAM_TAB_MAP_FIELDS
} from '@/store/workspace-layout/seam-record-fields'
import type { AgentStatusOrchestrationContext } from '../../../../shared/agent-status/contracts/agent-status-types'
import { selectVisibleAgentOrchestration } from './visible-agent-orchestration'

/** Store fields that can change the visible orchestration projection (row identities, terminal provenance, maps). */
export const VISIBLE_ORCHESTRATION_STORE_KEYS: readonly AppStoreKey[] = [
  'runtimeAgentOrchestrationByPaneKey',
  'remoteAgentOrchestrationByHost',
  'agentStatusByPaneKey',
  ...SEAM_TAB_MAP_FIELDS,
  SEAM_SCOPED_TAB_RECORD_FIELDS[0],
  ...workspaceOwnerKeys
]

/**
 * One pane's context from the same visible projection every list reads, without a whole-store
 * subscription: only the fields the projection consumes are watched.
 */
export function useVisibleAgentOrchestrationForPane(
  paneKey: string | null
): AgentStatusOrchestrationContext | undefined {
  const subscribe = useCallback(
    (listener: () => void) => subscribeAppStoreKeys(VISIBLE_ORCHESTRATION_STORE_KEYS, listener),
    []
  )
  const read = useCallback(
    () =>
      paneKey === null
        ? undefined
        : selectVisibleAgentOrchestration(useAppStore.getState())[paneKey],
    [paneKey]
  )
  return useSyncExternalStore(subscribe, read, read)
}
