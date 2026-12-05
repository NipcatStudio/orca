import type { Repo } from '../../shared/repository/repo-types'
import { readWorktreeMetaForRepo } from '../persistence/host-qualified-worktree-meta'

export function creationManifestIdForRepo(
  store: Parameters<typeof readWorktreeMetaForRepo>[0] | null,
  worktreeId: string,
  repo: Repo
): string | undefined {
  return readWorktreeMetaForRepo(store ?? {}, worktreeId, repo)?.creationManifestId
}
