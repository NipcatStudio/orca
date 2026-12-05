import type { RuntimeRpcSuccess } from '../../shared/remote-runtime/rpc/runtime-rpc-envelope'
import type { RuntimeCallOptions } from '../runtime/connection/types'
import type { HandlerContext } from '../dispatch/dispatch'
import type { CliRepoTarget } from './worktree-project-target'
import { RuntimeClientError } from '../runtime/connection/types'
import { getOptionalStringFlag } from '../arguments/flags'
import { printResult } from '../output/command-result-output'
import { WORKTREE_CREATOR_PREVIEW_RUNTIME_CAPABILITY } from '../../shared/remote-runtime/protocol/worktree-runtime-capabilities'

export async function previewWorktreeCreation(
  {
    flags,
    client
  }: {
    flags: HandlerContext['flags']
    client: {
      call: (
        method: string,
        params: unknown,
        options: RuntimeCallOptions
      ) => Promise<RuntimeRpcSuccess<unknown>>
    }
  },
  repoTarget: CliRepoTarget,
  name: string,
  branchNameOverride?: string
): Promise<void> {
  if (
    ['agent', 'activate', 'setup', 'run-hooks', 'retry-request', 'retry-launch'].some((flag) =>
      flags.has(flag)
    )
  ) {
    throw new RuntimeClientError(
      'invalid_argument',
      '--dry-run cannot start agents, run setup, activate or replay creation'
    )
  }
  const payload = {
    ...repoTarget,
    name,
    branchNameOverride,
    baseBranch: getOptionalStringFlag(flags, 'base-branch'),
    dryRun: true
  }
  const result = await client.call('worktree.create', payload, {
    requestSelection: {
      paramsForStatus: (raw: unknown) => {
        if (
          typeof raw !== 'object' ||
          raw === null ||
          !('capabilities' in raw) ||
          !Array.isArray(raw.capabilities) ||
          !raw.capabilities.includes(WORKTREE_CREATOR_PREVIEW_RUNTIME_CAPABILITY)
        ) {
          throw new RuntimeClientError(
            'incompatible_runtime',
            'This runtime cannot safely preview a worktree creator',
            { effectsApplied: false, requestSent: false }
          )
        }
        return payload
      }
    }
  })
  printResult(result, true, () => '')
}
