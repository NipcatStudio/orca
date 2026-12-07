import { execFile } from 'node:child_process'
import type {
  CommitBadge,
  CommitInclusionResult,
  RuntimeFreshnessState,
  SupersedingCommit
} from './protocol'

export type GitCommandResult = {
  code: number
  stdout: string
  stderr: string
}

export type GitRunner = (args: readonly string[], cwd: string) => Promise<GitCommandResult>

const GIT_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/~^-]{0,127}$/

function normalizeRelPath(value: string): string {
  return value.trim().replaceAll('\\', '/').replace(/^\.\//, '')
}

export function isValidGitRef(ref: string): boolean {
  return Boolean(ref) && !ref.startsWith('-') && !ref.includes('..') && GIT_REF_RE.test(ref)
}

export function defaultRunGit(args: readonly string[], cwd: string): Promise<GitCommandResult> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['--no-optional-locks', ...args],
      { cwd, windowsHide: true, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ code: 0, stdout: stdout ?? '', stderr: stderr ?? '' })
          return
        }
        const rawCode = (error as { code?: unknown }).code
        resolve({
          code: typeof rawCode === 'number' ? rawCode : 1,
          stdout: stdout ?? '',
          stderr: stderr ?? error.message
        })
      }
    )
  })
}

async function resolveCommitSha(
  repoPath: string,
  ref: string,
  runGit: GitRunner
): Promise<string | null> {
  const res = await runGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], repoPath)
  const sha = res.stdout.trim()
  return res.code === 0 && sha ? sha : null
}

async function resolveBranch(repoPath: string, runGit: GitRunner): Promise<string | null> {
  const res = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoPath)
  const branch = res.stdout.trim()
  return res.code === 0 && branch ? branch : null
}

async function extractCommitTouchedFiles(
  repoPath: string,
  commitSha: string,
  runGit: GitRunner
): Promise<string[]> {
  const res = await runGit(
    ['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', '-z', commitSha],
    repoPath
  )
  if (res.code !== 0 || !res.stdout) {
    return []
  }
  const seen = new Set<string>()
  for (const token of res.stdout.split('\0')) {
    const norm = normalizeRelPath(token)
    if (norm) {
      seen.add(norm)
    }
  }
  return [...seen]
}

async function findSupersedingCommits(
  repoPath: string,
  targetSha: string,
  headSha: string,
  touchedFiles: readonly string[],
  runGit: GitRunner
): Promise<SupersedingCommit[]> {
  if (touchedFiles.length === 0 || targetSha === headSha) {
    return []
  }
  const res = await runGit(
    ['log', '--format=COMMIT:%H%x09%h%x09%s', '--name-only', `${targetSha}..${headSha}`],
    repoPath
  )
  if (res.code !== 0 || !res.stdout) {
    return []
  }

  const touchedSet = new Set(touchedFiles.map(normalizeRelPath).filter(Boolean))
  const superseding: SupersedingCommit[] = []
  let current: { sha: string; shortSha: string; subject: string; files: Set<string> } | null = null

  const flush = (): void => {
    if (!current) {
      return
    }
    const overlappingFiles = [...current.files].filter((file) => touchedSet.has(file)).sort()
    if (overlappingFiles.length > 0) {
      superseding.push({
        sha: current.sha,
        shortSha: current.shortSha,
        subject: current.subject,
        overlappingFiles
      })
    }
    current = null
  }

  for (const line of res.stdout.split(/\r?\n/)) {
    if (line.startsWith('COMMIT:')) {
      flush()
      const parts = line.slice('COMMIT:'.length).split('\t')
      current = {
        sha: parts[0] ?? '',
        shortSha: parts[1] ?? '',
        subject: parts.slice(2).join('\t'),
        files: new Set<string>()
      }
      continue
    }
    if (current) {
      const file = normalizeRelPath(line)
      if (file) {
        current.files.add(file)
      }
    }
  }
  flush()
  return superseding
}

export type EvaluateCommitInclusionInput = {
  repoPath: string
  targetCommit: string
  touchedFiles?: readonly string[]
  runtimeFreshness?: RuntimeFreshnessState
  badges?: CommitBadge[]
  safeCommit?: string
  runGit?: GitRunner
}

/**
 * Evaluates whether `targetCommit` is included, superseded, not included, or unknown in `repoPath`.
 */
export async function evaluateCommitInclusion(
  input: EvaluateCommitInclusionInput
): Promise<CommitInclusionResult> {
  const runGit = input.runGit ?? defaultRunGit
  const baseExtras = {
    ...(input.runtimeFreshness ? { runtimeFreshness: input.runtimeFreshness } : {}),
    ...(input.badges ? { badges: input.badges } : {}),
    ...(input.safeCommit ? { safeCommit: input.safeCommit } : {})
  }

  if (!isValidGitRef(input.targetCommit)) {
    return {
      state: 'unknown',
      targetCommit: input.targetCommit,
      headCommit: null,
      branch: null,
      touchedFiles: [],
      supersedingCommits: [],
      detail: 'Invalid commit reference.',
      ...baseExtras
    }
  }

  const headCommit = await resolveCommitSha(input.repoPath, 'HEAD', runGit)
  if (!headCommit) {
    return {
      state: 'unknown',
      targetCommit: input.targetCommit,
      headCommit: null,
      branch: null,
      touchedFiles: [],
      supersedingCommits: [],
      detail: 'Repository HEAD is unavailable.',
      ...baseExtras
    }
  }

  const branch = await resolveBranch(input.repoPath, runGit)
  const targetSha = await resolveCommitSha(input.repoPath, input.targetCommit, runGit)
  if (!targetSha) {
    return {
      state: 'not_included',
      targetCommit: input.targetCommit,
      headCommit,
      branch,
      touchedFiles: [],
      supersedingCommits: [],
      detail: 'Target commit does not exist in this repository.',
      ...baseExtras
    }
  }

  const ancestorRes = await runGit(
    ['merge-base', '--is-ancestor', targetSha, headCommit],
    input.repoPath
  )
  if (ancestorRes.code === 1) {
    return {
      state: 'not_included',
      targetCommit: targetSha,
      headCommit,
      branch,
      touchedFiles: [],
      supersedingCommits: [],
      detail: 'Target commit is not an ancestor of HEAD.',
      ...baseExtras
    }
  }
  if (ancestorRes.code !== 0) {
    return {
      state: 'unknown',
      targetCommit: targetSha,
      headCommit,
      branch,
      touchedFiles: [],
      supersedingCommits: [],
      detail: ancestorRes.stderr.trim() || 'git merge-base failed.',
      ...baseExtras
    }
  }

  const resolvedTouched =
    input.touchedFiles && input.touchedFiles.length > 0
      ? [...new Set(input.touchedFiles.map(normalizeRelPath).filter(Boolean))]
      : await extractCommitTouchedFiles(input.repoPath, targetSha, runGit)

  if (targetSha === headCommit) {
    return {
      state: 'included',
      targetCommit: targetSha,
      headCommit,
      branch,
      touchedFiles: resolvedTouched,
      supersedingCommits: [],
      detail: 'HEAD matches the target commit.',
      ...baseExtras
    }
  }

  const supersedingCommits = await findSupersedingCommits(
    input.repoPath,
    targetSha,
    headCommit,
    resolvedTouched,
    runGit
  )

  return {
    state: supersedingCommits.length > 0 ? 'superseded' : 'included',
    targetCommit: targetSha,
    headCommit,
    branch,
    touchedFiles: resolvedTouched,
    supersedingCommits,
    detail:
      supersedingCommits.length > 0
        ? `Superseded by ${supersedingCommits.length} commit(s) touching overlapping files.`
        : 'Included in HEAD with no later commits overwriting touched files.',
    ...baseExtras
  }
}
