import { MAX_CREATOR_TIMEOUT_MS } from '../../worktree-creator-config'
// Leave time for verification after the longest configured creator execution.
export const WORKTREE_CREATE_TIMEOUT_MS = MAX_CREATOR_TIMEOUT_MS + 60_000

// Allow git worktree selector scans over WSL2/SSH to finish under heavy agent load.
export const WORKTREE_SET_TIMEOUT_MS = 3 * 60_000
