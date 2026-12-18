import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { SymmetricWorktreeRemovalPlanner } from './removal'
import { WorktreeManifestStore } from './manifest'
import { roots, setup } from './creation-test-repositories'

afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  )
})

// Integration: real Git worktrees on loaded CI need more than the default timeout.
it('leaves a replacement directory intact when the accepted checkout moves during admission', async () => {
  const f = await setup()
  const result = await f.run()
  const original = join(f.root, 'original')
  const originalContent = await readFile(join(f.target, 'tracked.txt'))
  let swapped = false
  const planner = new SymmetricWorktreeRemovalPlanner(new WorktreeManifestStore(f.manifests))
  await expect(
    planner.remove(result.metadata.creationManifestId!, f.target, true, true, {
      beforeDelete: async () => {
        if (swapped) {
          return
        }
        swapped = true
        const marker = await readFile(join(f.target, '.git'))
        await rename(f.target, original)
        await mkdir(f.target)
        await writeFile(join(f.target, '.git'), marker)
        await writeFile(join(f.target, 'replacement.txt'), 'keep')
      }
    })
  ).rejects.toThrow(/different|changed|confirm/i)
  expect(await readFile(join(f.target, 'replacement.txt'), 'utf8')).toBe('keep')
  const replaced = await readFile(join(original, 'tracked.txt'))
  expect(replaced.length).toBe(originalContent.length)
  expect(replaced.equals(originalContent)).toBe(true)
}, 120_000)
