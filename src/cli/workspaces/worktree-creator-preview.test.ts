import { expect, it, vi } from 'vitest'
import { previewWorktreeCreation } from './worktree-creator-preview'
import type { RuntimeCallOptions } from '../runtime/connection/types'
import { WORKTREE_CREATOR_PREVIEW_RUNTIME_CAPABILITY } from '../../shared/remote-runtime/protocol/worktree-runtime-capabilities'

it('refuses an old host on the sending connection before dry-run can become a real create', async () => {
  const sent = vi.fn()
  const call = async (_method: string, _params: unknown, options: RuntimeCallOptions) => {
    const payload = options.requestSelection?.paramsForStatus?.({ capabilities: [] })
    sent(payload)
    throw new Error('stopped before output')
  }
  const context = { flags: new Map(), client: { call } }
  await expect(previewWorktreeCreation(context, { repo: 'r' }, 'preview')).rejects.toMatchObject({
    code: 'incompatible_runtime'
  })
  expect(sent).not.toHaveBeenCalled()
})

it('preserves dry-run and host qualification after capability selection', async () => {
  const sent = vi.fn()
  const call = async (_method: string, _params: unknown, options: RuntimeCallOptions) => {
    sent(
      options.requestSelection?.paramsForStatus?.({
        capabilities: [WORKTREE_CREATOR_PREVIEW_RUNTIME_CAPABILITY]
      })
    )
    throw new Error('stopped before output')
  }
  const context = { flags: new Map(), client: { call } }
  await expect(
    previewWorktreeCreation(context, { repo: 'r', repoHostId: 'local' }, 'preview')
  ).rejects.toThrow('stopped before output')
  expect(sent).toHaveBeenCalledWith({
    repo: 'r',
    repoHostId: 'local',
    name: 'preview',
    branchNameOverride: undefined,
    baseBranch: undefined,
    dryRun: true
  })
})
