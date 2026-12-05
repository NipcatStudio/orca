import { getErrorCode } from '../git/worktrees/worktree-operation-options'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseOrcaYaml } from '../../shared/workspace-setup/orca-yaml'
import {
  normalizeCustomWorktreeCreator,
  normalizeRepoWorktreeCreator
} from '../../shared/worktree-creator-config'
import type {
  CustomWorktreeCreatorConfig,
  RepoWorktreeCreatorSettings
} from '../../shared/worktree-creator-config'

export function computeWorktreeCreatorFingerprint(config: CustomWorktreeCreatorConfig): string {
  return createHash('sha256')
    .update(JSON.stringify(normalizeCustomWorktreeCreator(config)))
    .digest('hex')
}

export class WorktreeCreatorError extends Error {
  get data(): unknown {
    return this.details
  }
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: unknown
  ) {
    super(message)
    this.name = 'WorktreeCreatorError'
  }
}

export function selectWorktreeCreator(
  settings: RepoWorktreeCreatorSettings | undefined,
  yaml?: CustomWorktreeCreatorConfig
) {
  const local = normalizeRepoWorktreeCreator(settings)
  if (local?.mode === 'windows-refs-cow') {
    return undefined
  }
  if ((local?.mode === 'custom' || local?.mode === 'auto') && local.custom) {
    return normalizeCustomWorktreeCreator(local.custom)
  }
  if (local?.mode === 'default') {
    return undefined
  }
  if (yaml) {
    const config = normalizeCustomWorktreeCreator(yaml)
    const fingerprint = computeWorktreeCreatorFingerprint(config)
    if (local?.approvedYamlCreatorFingerprint !== fingerprint) {
      throw new WorktreeCreatorError(
        'creator_approval_required',
        'Repository worktree creator requires explicit local approval',
        {
          fingerprint,
          command: config.command
        }
      )
    }
    return config
  }
  if (local?.mode === 'custom') {
    throw new WorktreeCreatorError('creator_config_invalid', 'No custom creator configured')
  }
  return undefined
}

export function assertCreatorExecutionHost(
  settings: RepoWorktreeCreatorSettings | undefined,
  yaml?: CustomWorktreeCreatorConfig
): void {
  if (settings?.mode === 'windows-refs-cow' || selectWorktreeCreator(settings, yaml)) {
    throw new WorktreeCreatorError(
      'creator_host_unsupported',
      'Custom creators require a native Orca runtime on the execution host; SSH/WSL proxy execution is not supported'
    )
  }
}

export async function resolveWorktreeCreator(
  sourcePath: string,
  settings?: RepoWorktreeCreatorSettings
) {
  if (
    settings?.mode === 'default' ||
    settings?.mode === 'windows-refs-cow' ||
    ((settings?.mode === 'custom' || settings?.mode === 'auto') && settings.custom)
  ) {
    return selectWorktreeCreator(settings)
  }
  let text: string
  try {
    text = await readFile(join(sourcePath, 'orca.yaml'), 'utf8')
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      return selectWorktreeCreator(settings)
    }
    throw error
  }
  return selectWorktreeCreator(settings, parseOrcaYaml(text)?.worktree?.creator)
}
