import type { AddWorktreeResult } from '../../git/worktrees/worktree-operation-options'
import type { WorktreeCreationStrategy } from './types'

export class GitCheckoutWorktreeCreationStrategy implements WorktreeCreationStrategy {
  constructor(private readonly checkout: () => Promise<AddWorktreeResult | undefined>) {}

  async create(): Promise<{ protocolVersion: 1; repositories: []; gitResult: AddWorktreeResult }> {
    return { protocolVersion: 1, repositories: [], gitResult: (await this.checkout()) ?? {} }
  }
}
