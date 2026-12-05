import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createWorktreeWithStrategy } from './service'
export const roots: string[] = []
export const fixture = resolve('src/main/worktree-creation/fixtures/creator.cjs')
export function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  }).trimEnd()
}
export async function repo(path: string) {
  await mkdir(path)
  git(path, ['init', '--quiet'])
  git(path, ['config', 'user.name', 'Test'])
  git(path, ['config', 'user.email', 'test@example.com'])
  await writeFile(join(path, 'tracked.txt'), 'content\n')
  git(path, ['add', '.'])
  git(path, ['commit', '--quiet', '-m', 'initial'])
}
export async function setup(nested = false) {
  const root = await mkdtemp(join(tmpdir(), 'orca-creator-integration-'))
  roots.push(root)
  const source = join(root, 'source')
  await repo(source)
  if (nested) {
    const inner = join(root, 'inner')
    const middle = join(root, 'middle')
    await repo(inner)
    await repo(middle)
    git(middle, ['submodule', 'add', inner, 'inner'])
    git(middle, ['commit', '--quiet', '-am', 'inner'])
    git(source, ['submodule', 'add', middle, 'middle'])
    git(source, ['commit', '--quiet', '-am', 'middle'])
    git(source, ['submodule', 'update', '--init', '--recursive'])
  }
  const target = join(root, 'target')
  const manifests = join(root, 'manifests')
  const run = (
    behavior = 'normal',
    dryRun = false,
    limits = {},
    signal?: AbortSignal,
    onProgress?: () => void
  ) =>
    createWorktreeWithStrategy({
      repo: {
        path: source,
        worktreeCreator: {
          mode: 'custom',
          custom: {
            command: [process.execPath, fixture],
            supportsDryRun: true,
            env: { CREATOR_TEST_BEHAVIOR: behavior },
            ...limits
          }
        }
      },
      targetPath: target,
      branch: 'created',
      baseRef: 'HEAD',
      dryRun,
      signal,
      onProgress,
      manifestDirectory: manifests,
      defaultCreate: async () => {
        throw new Error('Default creator must not run')
      }
    })
  return { root, source, target, manifests, run }
}
