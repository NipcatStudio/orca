import { rm, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { git, roots, setup } from './creation-test-repositories'
import { WorktreeManifestStore } from './manifest'
import { SymmetricWorktreeRemovalPlanner } from './removal'
import { assertSourcesUnchanged, captureSourceRepositories } from './repository-state'

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

// Integration: real Git worktrees on loaded CI need more than the default timeout.
it('resumes a journal after child removal and completes pending branch cleanup', async () => {
  const f = await setup(true)
  const before = await captureSourceRepositories(f.source)
  const result = await f.run()
  const id = result.metadata.creationManifestId!
  const store = new WorktreeManifestStore(f.manifests)
  const manifest = await store.read(id)
  const child = manifest.repositories.at(-1)!
  git(child.sourcePath, ['worktree', 'remove', child.targetPath])
  manifest.state = 'removing'
  manifest.removedRepositories = [child.relativePath]
  await store.write(manifest)
  await new SymmetricWorktreeRemovalPlanner(store).remove(id, f.target, true)
  for (const source of before) {
    expect(
      git(source.sourcePath, ['for-each-ref', '--format=%(refname)', 'refs/heads/created'])
    ).toBe('')
    expect(await readdir(join(source.commonDir, 'worktrees')).catch(() => [])).toEqual([])
  }
  await assertSourcesUnchanged(before)
}, 120_000)

// Integration: real Git index locks take longer than the default timeout on loaded CI.
it('blocks creation when an initialized nested source has an active index lock', async () => {
  const f = await setup(true)
  const sources = await captureSourceRepositories(f.source)
  await writeFile(`${sources.at(-1)!.indexPath}.lock`, 'busy')
  await expect(f.run()).rejects.toThrow(/index.lock/)
  expect(await readdir(f.root)).not.toContain('target')
}, 120_000)
