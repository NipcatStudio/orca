import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { createWorktreeWithStrategy } from './service'
import { fixture, git, roots, setup } from './creation-test-repositories'

afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  )
})

// Integration: real Git worktrees on loaded CI need more than the default timeout.
it('uses the remote branch rather than a shadowing tag and preserves upstream lineage', async () => {
  const f = await setup()
  git(f.source, ['remote', 'add', 'origin', f.source])
  git(f.source, ['tag', 'origin/created'])
  await writeFile(join(f.source, 'tracked.txt'), 'remote tip\n')
  git(f.source, ['commit', '-am', 'remote tip'])
  const tip = git(f.source, ['rev-parse', 'HEAD'])
  git(f.source, ['update-ref', 'refs/remotes/origin/created', tip])
  const result = await createWorktreeWithStrategy({
    repo: {
      path: f.source,
      worktreeCreator: { mode: 'custom', custom: { command: [process.execPath, fixture] } }
    },
    targetPath: f.target,
    branch: 'created',
    baseRef: 'origin/created',
    branchPolicy: { trackRemoteBranch: true },
    manifestDirectory: f.manifests,
    defaultCreate: async () => {
      throw new Error('unexpected default creator')
    }
  })
  expect(result.plan?.baseRef).toBe('refs/remotes/origin/created')
  expect(git(f.target, ['rev-parse', 'HEAD'])).toBe(tip)
  expect(git(f.target, ['config', 'branch.created.base'])).toBe('refs/remotes/origin/created')
  expect(git(f.target, ['config', 'branch.created.remote'])).toBe('origin')
  expect(git(f.target, ['config', 'branch.created.merge'])).toBe('refs/heads/created')
  expect(result.gitResult.upstreamWarning).toBeUndefined()
}, 120_000)
