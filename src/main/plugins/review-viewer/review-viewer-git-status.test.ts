import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { registerPluginWorkerSourceHooks } from '../workers/child-runtime/plugin-worker-source-hooks'

const PLUGIN_ROOT = resolve('examples/plugins/review-viewer')

type CommitInclusionResult = {
  state: 'included' | 'superseded' | 'not_included' | 'unknown'
  targetCommit: string
  headCommit: string | null
  branch: string | null
  safeCommit?: string
  badges?: { name: string; state: string; url?: string }[]
  touchedFiles: string[]
  supersedingCommits: {
    sha: string
    shortSha: string
    subject: string
    overlappingFiles: string[]
  }[]
  runtimeFreshness?: string
}

type GitStatusModule = {
  evaluateCommitInclusion: (input: {
    repoPath: string
    targetCommit: string
    touchedFiles?: readonly string[]
    runtimeFreshness?: string
    badges?: { name: string; state: string; url?: string }[]
    safeCommit?: string
  }) => Promise<CommitInclusionResult>
}

let gitStatusModule: GitStatusModule
const tempDirs: string[] = []

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com'
    }
  }).trim()
}

async function createTempRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'orca-review-git-'))
  tempDirs.push(dir)
  git(dir, ['init'])
  git(dir, ['checkout', '-B', 'main'])
  return dir
}

async function commitFile(
  dir: string,
  relPath: string,
  content: string,
  message: string
): Promise<string> {
  await writeFile(join(dir, relPath), content, 'utf8')
  git(dir, ['add', relPath])
  git(dir, ['commit', '-m', message])
  return git(dir, ['rev-parse', 'HEAD'])
}

beforeAll(async () => {
  if (!process.versions.bun) {
    registerPluginWorkerSourceHooks(PLUGIN_ROOT)
  }
  gitStatusModule = (await import(
    /* @vite-ignore */ pathToFileURL(join(PLUGIN_ROOT, 'src', 'git-status.ts')).href
  )) as GitStatusModule
})

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('review-viewer 4-state commit inclusion engine', () => {
  it('returns included when commit is in HEAD and untouched by later commits', async () => {
    const repo = await createTempRepo()
    const target = await commitFile(repo, 'a.txt', 'v1\n', 'feat: add a')
    const head = await commitFile(repo, 'b.txt', 'v1\n', 'feat: add b')

    const res = await gitStatusModule.evaluateCommitInclusion({
      repoPath: repo,
      targetCommit: target,
      runtimeFreshness: 'fresh',
      safeCommit: head,
      badges: [{ name: 'Win64', state: 'success' }]
    })

    expect(res.state).toBe('included')
    expect(res.targetCommit).toBe(target)
    expect(res.headCommit).toBe(head)
    expect(res.branch).toBe('main')
    expect(res.touchedFiles).toEqual(['a.txt'])
    expect(res.supersedingCommits).toEqual([])
    expect(res.runtimeFreshness).toBe('fresh')
    expect(res.safeCommit).toBe(head)
    expect(res.badges).toEqual([{ name: 'Win64', state: 'success' }])
  })

  it('returns superseded with overriding commit and overlapping files when later commit modifies same file', async () => {
    const repo = await createTempRepo()
    const target = await commitFile(repo, 'combat.cpp', 'int dmg = 10;\n', 'feat: initial combat')
    await commitFile(repo, 'readme.md', 'docs\n', 'docs: update')
    const overrideSha = await commitFile(
      repo,
      'combat.cpp',
      'int dmg = 20;\n',
      'fix: rebalance dmg'
    )

    const res = await gitStatusModule.evaluateCommitInclusion({
      repoPath: repo,
      targetCommit: target,
      runtimeFreshness: 'loaded_stale_binary'
    })

    expect(res.state).toBe('superseded')
    expect(res.runtimeFreshness).toBe('loaded_stale_binary')
    expect(res.supersedingCommits).toEqual([
      {
        sha: overrideSha,
        shortSha: overrideSha.slice(0, 7),
        subject: 'fix: rebalance dmg',
        overlappingFiles: ['combat.cpp']
      }
    ])
  })

  it('returns not_included for commits on an unmerged side branch or missing SHA', async () => {
    const repo = await createTempRepo()
    await commitFile(repo, 'base.txt', 'base\n', 'chore: base')
    git(repo, ['checkout', '-b', 'feature/unmerged'])
    const sideSha = await commitFile(repo, 'side.txt', 'side\n', 'feat: side')
    git(repo, ['checkout', 'main'])

    const unmerged = await gitStatusModule.evaluateCommitInclusion({
      repoPath: repo,
      targetCommit: sideSha
    })
    expect(unmerged.state).toBe('not_included')

    const missing = await gitStatusModule.evaluateCommitInclusion({
      repoPath: repo,
      targetCommit: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'
    })
    expect(missing.state).toBe('not_included')
  })

  it('returns unknown for non-git directory or invalid commit ref', async () => {
    const nonRepo = await mkdtemp(join(tmpdir(), 'orca-review-nonrepo-'))
    tempDirs.push(nonRepo)

    const nonGitRes = await gitStatusModule.evaluateCommitInclusion({
      repoPath: nonRepo,
      targetCommit: 'abc1234'
    })
    expect(nonGitRes.state).toBe('unknown')

    const repo = await createTempRepo()
    await commitFile(repo, 'base.txt', 'base\n', 'chore: base')
    const badRefRes = await gitStatusModule.evaluateCommitInclusion({
      repoPath: repo,
      targetCommit: '--upload-pack=bad'
    })
    expect(badRefRes.state).toBe('unknown')
  })
})
