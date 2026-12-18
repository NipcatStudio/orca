import { OrcaRuntimeWithGroupFolderSetup } from './runtime-group-folder-setup-host'
import type { RuntimeManagedWorktreeCreateArgs } from './runtime-managed-worktree-create-types'

export abstract class OrcaRuntimeWithCreatorPreview extends OrcaRuntimeWithGroupFolderSetup {
  /** A window, an agent or a PTY host can show setup in a terminal; otherwise it runs in-process. */
  protected canUseSetupRunner(startup: unknown): boolean {
    return (
      this.authoritativeWindowId !== null || Boolean(startup) || Boolean(this.ptyController?.spawn)
    )
  }

  async previewManagedWorktree(args: {
    repoSelector: RuntimeManagedWorktreeCreateArgs['repoSelector']
    name?: string
    baseBranch?: string
    branchNameOverride?: string
  }) {
    const { previewWorktreeCreator } = await import('./runtime-worktree-creator-preview')
    return previewWorktreeCreator(
      await this.resolveRepoSelector(args.repoSelector),
      this.requireStore(),
      args
    )
  }
}
