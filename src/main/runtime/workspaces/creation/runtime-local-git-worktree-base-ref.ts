import type { LocalGitExecOptions } from '../../../git/refs/resolution/repo-default-base-ref'
import type {
  RemoteFetchResult,
  RemoteTrackingBase
} from '../../repositories/runtime-remote-fetch-controller'
import { staleRemoteTrackingBaseWarning } from '../../repositories/runtime-remote-tracking-base-fetch'
import {
  applyDeferredTrackingBaseFallbackIfAbsent,
  type RuntimeLocalWorktreeCreateBase
} from './runtime-local-worktree-create-base'
import type { WorktreeCreateTimingRecorder } from '../../../workspaces/creation/worktree-create-timing'

export type RuntimeLocalBaseRefRefresh = {
  /** Awaits the deferred refresh started before naming, if any; returns a warning when it failed. */
  finish: (
    checkoutExistingBranch: boolean,
    options?: { skipRequiredBaseSettlement?: boolean }
  ) => Promise<string | undefined>
}

// Refresh cannot change base/name; overlap it with naming's PR lookup, then await before add as desktop does.
export function startRuntimeLocalBaseRefRefresh(args: {
  repoPath: string
  base: RuntimeLocalWorktreeCreateBase
  allowLocalBaseFallback?: boolean
  localWorktreeGitOptions: LocalGitExecOptions
  hasRemoteTrackingRef?: (
    repoPath: string,
    base: RemoteTrackingBase,
    options?: LocalGitExecOptions
  ) => Promise<boolean>
  refreshRemoteTrackingBase: (
    repoPath: string,
    base: RemoteTrackingBase,
    options?: LocalGitExecOptions
  ) => Promise<RemoteFetchResult>
  fetchRemote: (repoPath: string, remote: string, options?: LocalGitExecOptions) => Promise<void>
  timing: WorktreeCreateTimingRecorder
}): RuntimeLocalBaseRefRefresh {
  const { remoteTrackingBase, deferredRefresh } = args.base
  if (remoteTrackingBase && deferredRefresh === 'tracking_ref') {
    const refresh = args.refreshRemoteTrackingBase(
      args.repoPath,
      remoteTrackingBase,
      args.localWorktreeGitOptions
    )
    // Handle refresh rejection even if naming throws before finish awaits it.
    void refresh.catch(() => undefined)
    let settledRefresh: Promise<RemoteFetchResult> | null = null
    let settledFallback: Promise<boolean> | null = null
    const awaitRefresh = (): Promise<RemoteFetchResult> =>
      (settledRefresh ??= args.timing.time('refresh_base_ref', () => refresh))
    const settleRequiredBase = async (result: RemoteFetchResult): Promise<boolean> => {
      if (
        (!result.ok || result.cached) &&
        args.hasRemoteTrackingRef &&
        !(await args.hasRemoteTrackingRef(
          args.repoPath,
          remoteTrackingBase,
          args.localWorktreeGitOptions
        ))
      ) {
        // Confirm true absence before switching bases so a transient object read error never picks a different branch.
        return applyDeferredTrackingBaseFallbackIfAbsent({
          repoPath: args.repoPath,
          base: args.base,
          remoteTrackingBase,
          refreshOk: result.ok,
          allowLocalBaseFallback: args.allowLocalBaseFallback,
          localWorktreeGitOptions: args.localWorktreeGitOptions
        })
      }
      return false
    }
    return {
      finish: async (checkoutExistingBranch, options) => {
        const result = await awaitRefresh()
        if (options?.skipRequiredBaseSettlement) {
          return staleRemoteTrackingBaseWarning(result, remoteTrackingBase, checkoutExistingBranch)
        }
        const fellBack = await (settledFallback ??= settleRequiredBase(result))
        if (fellBack) {
          return undefined
        }
        return staleRemoteTrackingBaseWarning(result, remoteTrackingBase, checkoutExistingBranch)
      }
    }
  }
  if (deferredRefresh === 'origin') {
    const originFetch = args.fetchRemote(args.repoPath, 'origin', args.localWorktreeGitOptions)
    void originFetch.catch(() => undefined)
    return {
      finish: async () => {
        try {
          await args.timing.time('refresh_base_ref', () => originFetch)
        } catch {}
        return undefined
      }
    }
  }
  return { finish: async () => undefined }
}
