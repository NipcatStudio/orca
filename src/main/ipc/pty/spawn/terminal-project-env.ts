import { getRepoIdFromWorktreeId } from '../../../../shared/worktree/id'
import type { GlobalSettings } from '../../../../shared/settings/global-settings-types'
import type { Store } from '../../../persistence/loading-store/store'
import {
  mergeProjectEnvDefaults,
  resolveProjectRuntimeContext
} from '../../../runtime/project-context/project-runtime-context-resolver'
import { buildWindowsCpuAffinityEnvOverrides } from '../../../windows/windows-cpu-affinity'

function hasProjectSecretStoreMethods(
  store: unknown
): store is Pick<Store, 'getRepo' | 'getProjects' | 'getProjectHostSetups'> {
  return (
    Boolean(store) &&
    typeof store === 'object' &&
    store !== null &&
    'getRepo' in store &&
    typeof store.getRepo === 'function' &&
    'getProjects' in store &&
    typeof store.getProjects === 'function' &&
    'getProjectHostSetups' in store &&
    typeof store.getProjectHostSetups === 'function'
  )
}

function readStoreSettings(store: unknown): GlobalSettings | undefined {
  if (
    Boolean(store) &&
    typeof store === 'object' &&
    store !== null &&
    'getSettings' in store &&
    typeof (store as { getSettings?: unknown }).getSettings === 'function'
  ) {
    return (store as Pick<Store, 'getSettings'>).getSettings()
  }
  return undefined
}

export async function injectTerminalProjectEnv(args: {
  store: unknown
  worktreeId: string | undefined
  spawnOptions: { env?: Record<string, string> }
  env: Record<string, string> | undefined
}): Promise<void> {
  if (process.platform === 'win32') {
    const affinityEnv = buildWindowsCpuAffinityEnvOverrides(readStoreSettings(args.store))
    if (Object.keys(affinityEnv).length > 0) {
      args.spawnOptions.env = { ...(args.spawnOptions.env ?? args.env), ...affinityEnv }
      if (args.env) {
        Object.assign(args.env, affinityEnv)
      }
    }
  }
  if (!args.worktreeId || !hasProjectSecretStoreMethods(args.store)) {
    return
  }
  const repoId = getRepoIdFromWorktreeId(args.worktreeId)
  const { env: projectEnv } = await resolveProjectRuntimeContext({
    store: args.store,
    repoId,
    principal: { kind: 'user-terminal' },
    stage: 'runtime',
    timeoutMs: 3_500
  })
  mergeProjectEnvDefaults(projectEnv, args.spawnOptions, args.env)
}
