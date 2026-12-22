import { rm, writeFile, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createWorktreeWithStrategy } from './service'
import { WorktreeManifestStore } from './manifest'
import { SymmetricWorktreeRemovalPlanner } from './removal'
import { assertSourcesUnchanged, captureSourceRepositories } from './repository-state'

import { fixture, git, repo, roots, setup } from './creation-test-repositories'
import { installRealWorkerThreadChildProcesses } from '../../worker-thread-child-process/worker-thread-child-process-real.test-fixtures'

installRealWorkerThreadChildProcesses()

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('custom creator real Git contract', () => {
  // Integration: real Git submodules on loaded CI need more than the default timeout.
  it('creates, verifies and removes a multi-level submodule tree without source pollution or stale registrations', async () => {
    const f = await setup(true)
    const before = await captureSourceRepositories(f.source)
    const result = await f.run()
    const id = result.metadata.creationManifestId!
    const store = new WorktreeManifestStore(f.manifests)
    expect((await store.read(id)).repositories).toHaveLength(3)
    await assertSourcesUnchanged(before)
    await writeFile(join(f.target, 'middle', 'inner', 'dirty.txt'), 'dirty')
    const planner = new SymmetricWorktreeRemovalPlanner(store)
    await expect(planner.remove(id, f.target)).rejects.toThrow(/uncommitted/)
    expect(git(f.target, ['rev-parse', '--is-inside-work-tree'])).toBe('true')
    await planner.remove(id, f.target, true)
    for (const source of before) {
      expect(git(source.sourcePath, ['worktree', 'list', '--porcelain'])).not.toContain(
        f.target.replaceAll('\\', '/')
      )
      expect(
        git(source.sourcePath, ['for-each-ref', '--format=%(refname)', 'refs/heads/created'])
      ).toBe('')
      expect(await readdir(join(source.commonDir, 'worktrees')).catch(() => [])).toHaveLength(0)
    }
    await assertSourcesUnchanged(before)
    await expect(readFile(await store.path(id))).rejects.toThrow()
  }, 120_000)

  it('performs dry-run without target, metadata or manifest and reports progress', async () => {
    const f = await setup()
    const progress = vi.fn()
    const result = await createWorktreeWithStrategy({
      repo: {
        path: f.source,
        worktreeCreator: {
          mode: 'custom',
          custom: { command: [process.execPath, fixture, '{requestFile}'], supportsDryRun: true }
        }
      },
      targetPath: f.target,
      branch: 'preview',
      baseRef: 'HEAD',
      dryRun: true,
      manifestDirectory: f.manifests,
      onProgress: progress,
      defaultCreate: vi.fn()
    })
    expect(result.plan?.dryRun).toBe(true)
    expect(result.metadata).toEqual({})
    expect(progress).toHaveBeenCalledWith(expect.objectContaining({ stage: 'registering' }))
    expect(await readdir(f.manifests)).toEqual([])
    expect(git(f.source, ['worktree', 'list', '--porcelain'])).not.toContain('preview')
  })

  it.each([
    'fake',
    'escape',
    'change-index',
    'change-head',
    'shared-index',
    'wrong-version',
    'garbage',
    'large-output',
    'no-result'
  ])('rejects %s without automatically deleting unknown resources', async (behavior) => {
    const f = await setup()
    await expect(f.run(behavior)).rejects.toMatchObject({ code: 'creator_failed' })
    const names = (await readdir(f.manifests)).filter((name) => name.endsWith('.json'))
    expect(names).toHaveLength(1)
    expect(JSON.parse(await readFile(join(f.manifests, names[0]), 'utf8')).state).toBe('failed')
    expect(await readFile(join(f.source, 'tracked.txt'), 'utf8')).toBe('content\n')
  })

  it('rejects a dry-run that creates the target', async () => {
    const f = await setup()
    await expect(f.run('dry-write', true)).rejects.toThrow(/target already exists/)
  })

  it.each(['hang', 'progress-forever'])(
    'terminates %s with idle or total deadlines',
    async (behavior) => {
      const f = await setup()
      await expect(f.run(behavior, false, { timeoutMs: 1200, idleTimeoutMs: 500 })).rejects.toThrow(
        /timeout/
      )
    }
  )

  it.each(['dry-branch', 'change-head', 'change-index'])(
    'rejects dry-run source mutations: %s',
    async (behavior) => {
      const f = await setup()
      await expect(f.run(behavior, true)).rejects.toMatchObject({ code: 'creator_failed' })
    }
  )

  it('cancels a running creator and removes its request file', async () => {
    const f = await setup()
    const controller = new AbortController()
    await expect(
      f.run('hang', false, {}, controller.signal, () => controller.abort())
    ).rejects.toThrow(/canceled/)
    expect((await readdir(f.manifests)).some((name) => name.endsWith('.request.json'))).toBe(false)
  })

  // Integration: real Git worktrees on loaded CI need more than the default timeout.
  it('removes a clean nested tree without force and blocks locked descendants', async () => {
    const f = await setup(true)
    const before = await captureSourceRepositories(f.source)
    const result = await f.run()
    const id = result.metadata.creationManifestId!
    const store = new WorktreeManifestStore(f.manifests)
    const manifest = await store.read(id)
    const child = manifest.repositories.at(-1)!
    await writeFile(join(child.gitDir, 'locked'), 'locked for test')
    const planner = new SymmetricWorktreeRemovalPlanner(store)
    await expect(planner.remove(id, f.target, true)).rejects.toThrow(/locked/)
    await rm(join(child.gitDir, 'locked'))
    await planner.remove(id, f.target)
    await assertSourcesUnchanged(before)
    expect(await readdir(f.root)).not.toContain('target')
  }, 120_000)

  it('rejects escaped manifests and unknown nested repositories even with force', async () => {
    const f = await setup()
    const result = await f.run()
    const id = result.metadata.creationManifestId!
    const store = new WorktreeManifestStore(f.manifests)
    const manifest = await store.read(id)
    manifest.repositories[0].targetPath = f.source
    await store.write(manifest)
    const planner = new SymmetricWorktreeRemovalPlanner(store)
    await expect(planner.remove(id, f.target, true)).rejects.toThrow(/escapes|Unrecorded/)
    manifest.repositories[0].targetPath = f.target
    await store.write(manifest)
    await repo(join(f.target, 'unknown'))
    await expect(planner.remove(id, f.target, true)).rejects.toThrow(/Unrecorded/)
    expect(git(f.source, ['rev-parse', '--is-inside-work-tree'])).toBe('true')
  })

  it('keeps explicitly preserved branches', async () => {
    const f = await setup()
    const result = await f.run()
    const planner = new SymmetricWorktreeRemovalPlanner(new WorktreeManifestStore(f.manifests))
    expect(
      await planner.remove(result.metadata.creationManifestId!, f.target, false, false)
    ).toMatchObject({ preservedBranch: { branchName: 'created' } })
    expect(git(f.source, ['show-ref', '--verify', 'refs/heads/created'])).toContain(
      'refs/heads/created'
    )
  })

  it('wraps the default checkout without creating custom manifests', async () => {
    const f = await setup()
    const checkout = vi.fn(async () => {
      git(f.source, ['worktree', 'add', '-b', 'created', f.target, 'HEAD'])
      return {}
    })
    const result = await createWorktreeWithStrategy({
      repo: { path: f.source },
      targetPath: f.target,
      branch: 'created',
      baseRef: 'HEAD',
      manifestDirectory: f.manifests,
      defaultCreate: checkout
    })
    expect(checkout).toHaveBeenCalledOnce()
    expect(result.metadata).toEqual({})
    expect(await readdir(f.root)).not.toContain('manifests')
  })

  it('rejects overlapping paths and active index locks before starting a process', async () => {
    const f = await setup()
    await expect(
      createWorktreeWithStrategy({
        repo: { path: f.source },
        targetPath: join(f.source, 'child'),
        branch: 'x',
        baseRef: 'HEAD',
        dryRun: true,
        defaultCreate: vi.fn()
      })
    ).rejects.toThrow(/overlap/)
    await writeFile(join(f.source, '.git', 'index.lock'), 'busy')
    await expect(f.run()).rejects.toThrow(/index.lock/)
    expect(await readdir(f.root)).not.toContain('target')
  })
})
