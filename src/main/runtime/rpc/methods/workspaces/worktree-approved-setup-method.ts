import { notShared, defineMethod } from '../../core'
import { WorktreeRunApprovedSetup } from '../../../../../shared/rpc-contract/workspaces/worktree-params'
import { runApprovedCreatedWorktreeSetup } from '../../../workspaces/creation/created-worktree-approved-setup'

export const WORKTREE_APPROVED_SETUP_METHOD = defineMethod({
  name: 'worktree.runApprovedSetup',
  ...notShared('workspace'),
  params: WorktreeRunApprovedSetup,
  handler: async (params, { runtime }) =>
    runApprovedCreatedWorktreeSetup(runtime, params.worktree, params.approvedSetupHash, {
      wslUserAct: true
    })
})
