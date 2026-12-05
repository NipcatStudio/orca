import type {
  MaterializationMode,
  WorktreeCreatorMode,
  WorktreeCreationProgress
} from '../../shared/worktree-creator-config'
import type { AddWorktreeResult } from '../git/worktrees/worktree-operation-options'

export type RepositoryCreationRecord = {
  relativePath: string
  sourcePath: string
  targetPath: string
  branch: string
  branchCreated: boolean
  gitDir: string
  commonDir: string
  headOid: string
}

export type SourceRepositoryState = {
  relativePath: string
  sourcePath: string
  headOid: string
  indexPath: string
  indexHash: string | null
  commonDir: string
}

export type WorktreeCreationPlan = {
  operationId: string
  strategy: WorktreeCreatorMode
  sourcePath: string
  targetPath: string
  branch: string
  baseRef: string
  baseOid: string
  reuseExistingBranch: boolean
  materializationMode: MaterializationMode
  dryRun: boolean
  sources: SourceRepositoryState[]
}

export type WorktreeCreatorRequest = Omit<WorktreeCreationPlan, 'strategy' | 'sources'> & {
  protocolVersion: 1
}

export type CreationProgressEvent = WorktreeCreationProgress

export type CreationReceipt = {
  protocolVersion: 1
  repositories: RepositoryCreationRecord[]
  gitResult?: AddWorktreeResult
}

export type WorktreeCreationManifest = {
  protocolVersion: 1
  operationId: string
  strategy: WorktreeCreatorMode
  materializationMode: MaterializationMode
  sourcePath: string
  targetPath: string
  state: 'creating' | 'verified' | 'failed' | 'removing'
  repositories: RepositoryCreationRecord[]
  plannedSources: SourceRepositoryState[]
  removedRepositories?: string[]
  error?: string
}

export type WorktreeCreationStrategy = {
  create(
    plan: WorktreeCreationPlan,
    context: {
      signal?: AbortSignal
      requestDirectory: string
      onProgress?: (event: CreationProgressEvent) => void
    }
  ): Promise<CreationReceipt>
}
