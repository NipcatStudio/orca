import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir, chmod, open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { git, repo } from './creation-test-repositories'
import { createWorktreeWithStrategy } from './service'
import { probeRefsVolume, runRefsHelper, type ExtentEvidence } from './refs-cow-helper'
import { captureSourceRepositories, assertSourcesUnchanged } from './repository-state'
import { SymmetricWorktreeRemovalPlanner } from './removal'
import { WorktreeManifestStore } from './manifest'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
})
async function setup(base = tmpdir()) {
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'orca-refs-'))
  roots.push(root)
  const source = join(root, 'source'),
    target = join(root, 'target'),
    manifests = join(root, 'manifests')
  await repo(source)
  const run = (
    mode: 'auto' | 'windows-refs-cow' = 'windows-refs-cow',
    dryRun = false,
    baseRef = 'HEAD',
    signal?: AbortSignal,
    onProgress?: (event: { stage: string }) => void
  ) =>
    createWorktreeWithStrategy({
      repo: { path: source, worktreeCreator: { mode } },
      targetPath: target,
      branch: 'created',
      baseRef,
      dryRun,
      signal,
      onProgress,
      manifestDirectory: manifests,
      defaultCreate: async () => {
        git(source, ['worktree', 'add', '-b', 'created', target])
        return {}
      }
    })
  return { root, source, target, manifests, run }
}
describe.skipIf(process.platform !== 'win32')('Windows ReFS host selection', () => {
  it('rejects explicit CoW on NTFS without creating the target', async () => {
    const value = await setup()
    const probe = await probeRefsVolume(value.source, value.target)
    if (probe.isRefs) {
      return
    }
    await expect(value.run()).rejects.toMatchObject({ code: 'creator_refs_unsupported' })
    expect(await readdir(value.root)).toEqual(['source'])
  })
  it('auto preserves ordinary checkout on non-ReFS sources', async () => {
    const value = await setup()
    const probe = await probeRefsVolume(value.source, value.target)
    if (probe.isRefs) {
      return
    }
    const result = await value.run('auto')
    expect(result.metadata).toEqual({})
    expect((await readFile(join(value.target, 'tracked.txt'), 'utf8')).trim()).toBe('content')
  })
  it('honors cancellation before probing', async () => {
    const value = await setup()
    const controller = new AbortController()
    controller.abort()
    await expect(value.run('windows-refs-cow', false, 'HEAD', controller.signal)).rejects.toThrow()
    expect(await readdir(value.root)).toEqual(['source'])
  })
})

const refsRoot = process.env.ORCA_TEST_REFS_ROOT
describe.skipIf(process.platform !== 'win32' || !refsRoot)('opt-in real ReFS CoW', () => {
  it('probes volume GUIDs and rejects cross-volume targets in both modes', async () => {
    const value = await setup(refsRoot)
    const probe = await probeRefsVolume(value.source, value.target)
    expect(probe).toMatchObject({ sameVolume: true, isRefs: true, supportsBlockCloning: true })
    expect(probe.clusterSizeBytes).toBeGreaterThan(0)
    console.log('ReFS probe evidence', probe)
    if (process.env.ORCA_TEST_REFS_EVIDENCE) {
      await writeFile(process.env.ORCA_TEST_REFS_EVIDENCE, `${JSON.stringify({ probe })}\n`)
    }
    const outside = await mkdtemp(join(tmpdir(), 'orca-cross-volume-'))
    roots.push(outside)
    for (const mode of ['auto', 'windows-refs-cow'] as const) {
      await expect(
        createWorktreeWithStrategy({
          repo: { path: value.source, worktreeCreator: { mode } },
          targetPath: join(outside, 'target'),
          branch: 'rejected',
          baseRef: 'HEAD',
          manifestDirectory: value.manifests,
          defaultCreate: async () => {
            throw new Error('Unexpected fallback')
          }
        })
      ).rejects.toMatchObject({ code: 'creator_refs_unsupported' })
    }
    expect(await readdir(outside)).toEqual([])
  })
  // Integration: real Git worktrees on loaded CI need more than the default timeout.
  it('clones only clean tracked nested repositories and preserves write isolation and removal', async () => {
    const value = await setup(refsRoot)
    const probe = await probeRefsVolume(value.source, value.target)
    const inner = join(value.root, 'inner'),
      middle = join(value.root, 'middle')
    await repo(inner)
    await repo(middle)
    git(middle, ['submodule', 'add', inner, 'inner'])
    git(middle, ['commit', '-am', 'nested'])
    git(value.source, ['submodule', 'add', middle, 'middle'])
    git(value.source, ['commit', '-am', 'nested'])
    git(value.source, ['submodule', 'update', '--init', '--recursive'])
    const big = Buffer.alloc(probe.clusterSizeBytes * 32 + 173, 71)
    await writeFile(join(value.source, 'large.bin'), big)
    await writeFile(join(value.source, 'empty'), '')
    await writeFile(join(value.source, '小文件.txt'), 'Unicode')
    await writeFile(join(value.source, 'readonly.txt'), 'readonly')
    await writeFile(join(value.source, '.gitignore'), 'ignored.bin\n')
    const deep = join(
      value.source,
      ...Array.from({ length: 12 }, (_, i) => `deep-${i}-abcdefghijklmnop`)
    )
    await mkdir(deep, { recursive: true })
    await writeFile(join(deep, '深.txt'), 'deep')
    git(value.source, ['-c', 'core.longpaths=true', 'add', '.'])
    git(value.source, ['commit', '-m', 'fixtures'])
    await chmod(join(value.source, 'readonly.txt'), 0o444)
    await writeFile(join(value.source, 'untracked-generated.bin'), 'not ignored')
    await writeFile(join(value.source, 'ignored.bin'), 'ignored')
    await writeFile(join(value.source, 'middle', 'untracked-generated.bin'), 'nested untracked')
    const before = await captureSourceRepositories(value.source)
    await value.run('windows-refs-cow', true)
    expect(await readdir(value.root)).not.toContain('target')
    const result = await value.run('auto')
    expect(result.metadata.creationStrategy).toBe('windows-refs-cow')
    for (const source of before) {
      expect(
        git(join(value.target, source.relativePath), [
          '-c',
          'core.longpaths=true',
          'status',
          '--porcelain=v1'
        ])
      ).toBe('')
    }
    expect(await readdir(value.target)).not.toContain('untracked-generated.bin')
    expect(await readdir(value.target)).not.toContain('ignored.bin')
    expect(await readdir(join(value.target, 'middle'))).not.toContain('untracked-generated.bin')
    const largeCopy = await readFile(join(value.target, 'large.bin'))
    expect(largeCopy.length).toBe(big.length)
    expect(largeCopy.equals(big)).toBe(true)
    const inspect = () =>
      runRefsHelper<ExtentEvidence>('inspect', {
        sourcePath: join(value.source, 'large.bin'),
        targetPath: join(value.target, 'large.bin'),
        clusterSizeBytes: probe.clusterSizeBytes
      })
    const shared = await inspect()
    expect(shared.sourceFileId).not.toBe(shared.targetFileId)
    expect(shared.sharedBytes).toBeGreaterThanOrEqual(shared.alignedBytes)
    const hash = (buffer: Buffer) => createHash('sha256').update(buffer).digest('hex')
    const originalHash = hash(await readFile(join(value.source, 'large.bin')))
    const rewritten = Buffer.alloc(big.length, 13)
    const targetFile = await open(join(value.target, 'large.bin'), 'r+')
    try {
      await targetFile.writeFile(rewritten)
      // Extent evidence must observe committed allocation, not only cached writes.
      await targetFile.sync()
    } finally {
      await targetFile.close()
    }
    const rewrittenCopy = await readFile(join(value.target, 'large.bin'))
    expect(rewrittenCopy.length).toBe(rewritten.length)
    expect(rewrittenCopy.equals(rewritten)).toBe(true)
    const changed = await inspect()
    expect(changed.sharedBytes).toBeLessThan(shared.sharedBytes)
    expect(hash(await readFile(join(value.source, 'large.bin')))).toBe(originalHash)
    console.log('ReFS extent/write isolation evidence', { shared, changed, originalHash })
    if (process.env.ORCA_TEST_REFS_EVIDENCE) {
      await import('node:fs/promises').then(({ appendFile }) =>
        appendFile(
          process.env.ORCA_TEST_REFS_EVIDENCE!,
          `${JSON.stringify({ shared, changed, originalHash })}\n`
        )
      )
    }
    const removal = new SymmetricWorktreeRemovalPlanner(new WorktreeManifestStore(value.manifests))
    await expect(removal.remove(result.metadata.creationManifestId!, value.target)).rejects.toThrow(
      /changes/
    )
    await removal.remove(result.metadata.creationManifestId!, value.target, true)
    for (const source of before) {
      expect(
        git(source.sourcePath, ['worktree', 'list', '--porcelain']).match(/^worktree /gm)
      ).toHaveLength(1)
      expect(git(source.sourcePath, ['branch', '--list', 'created'])).toBe('')
    }
    await assertSourcesUnchanged(before)
  }, 300_000)
  it.each(['mutation', 'cancel'])(
    'fails closed with an owned journal on %s',
    async (behavior) => {
      const value = await setup(refsRoot)
      const before = await captureSourceRepositories(value.source)
      const controller = new AbortController()
      const creation = value.run('windows-refs-cow', false, 'HEAD', controller.signal, (event) => {
        if (behavior === 'mutation' && event.stage === 'preflight') {
          writeFileSync(join(value.source, 'tracked.txt'), 'concurrent source edit')
        }
        if (behavior === 'cancel' && event.stage === 'cloning') {
          controller.abort()
        }
      })
      await expect(creation).rejects.toMatchObject({
        code: behavior === 'mutation' ? 'source_mutated_during_clone' : 'creator_cancelled'
      })
      const journals = await readdir(value.manifests)
      const journal = JSON.parse(await readFile(join(value.manifests, journals[0]), 'utf8'))
      expect(journal.state).toBe('failed')
      expect(journal.repositories).toHaveLength(1)
      expect(journal.error).toContain('Rollback stopped at non-clean worktree')
      await assertSourcesUnchanged(before)
    },
    60_000
  )
  it.each(['dirty', 'staged', 'base', 'uninitialized'])(
    'rejects unsafe source: %s',
    async (behavior) => {
      const value = await setup(refsRoot)
      if (behavior === 'dirty' || behavior === 'staged') {
        await writeFile(join(value.source, 'tracked.txt'), 'changed')
        if (behavior === 'staged') {
          git(value.source, ['add', '.'])
        }
      } else if (behavior === 'base') {
        await writeFile(join(value.source, 'tracked.txt'), 'changed')
        git(value.source, ['commit', '-am', 'second'])
      } else {
        const sub = join(value.root, 'sub')
        await repo(sub)
        git(value.source, ['submodule', 'add', sub, 'sub'])
        git(value.source, ['commit', '-am', 'sub'])
        git(value.source, ['submodule', 'deinit', '-f', 'sub'])
      }
      await expect(
        value.run('windows-refs-cow', false, behavior === 'base' ? 'HEAD~1' : 'HEAD')
      ).rejects.toThrow(
        behavior === 'base'
          ? /baseline/
          : behavior === 'uninitialized'
            ? /initialized/
            : /Dirty tracked/
      )
      expect(await readdir(value.root)).not.toContain('target')
    }
  )
})
