import { OrcaRuntimeWithGroupFolderSetup } from './runtime-group-folder-setup-host'
import type { RuntimeManagedWorktreeCreateArgs } from './runtime-managed-worktree-create-types'

export abstract class OrcaRuntimeWithCreatorPreview extends OrcaRuntimeWithGroupFolderSetup {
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
