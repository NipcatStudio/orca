import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { tryAutoResolveCherryPick } from './nipcat-sync-resolve.mjs'

export const stableTag = /^v(\d+)\.(\d+)\.(\d+)$/
const cleanup = 'chore(ci): enforce Nipcat workflow allowlist'
const allowlist = ['nipcat-release.yml', 'nipcat-macos-backfill.yml', 'sync-upstream.yml'].map(
  (name) => `.github/workflows/${name}`
)
const identity = {
  GIT_AUTHOR_NAME: 'WAIXv',
  GIT_COMMITTER_NAME: 'WAIXv',
  GIT_AUTHOR_EMAIL: '93478503+WAIXv@users.noreply.github.com',
  GIT_COMMITTER_EMAIL: '93478503+WAIXv@users.noreply.github.com'
}

// Release preflight runs before workspace dependencies are installed.
export function git(...args) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...identity }
  }).trimEnd()
}

export function upstreamBaseline(ref = 'HEAD') {
  const merged = git(
    'tag',
    '--merged',
    ref,
    '--list',
    'v[0-9]*.[0-9]*.[0-9]*',
    '--sort=-v:refname'
  ).split('\n')
  const tag = merged.find((name) => stableTag.test(name))
  const expected = merged
    .find((name) => /^v\d+\.\d+\.\d+(?:-nipcat\.\d+)?$/.test(name))
    ?.split('-')[0]
  if (!tag || tag !== expected) {
    throw new Error(
      `Missing upstream baseline tag ${expected ?? '(unknown)'}. Fetch stable tags from stablyai/orca first.`
    )
  }
  return { tag, sha: git('merge-base', ref, `refs/tags/${tag}^{commit}`) }
}

export function customCommits(base, ref) {
  const log = git(
    'log',
    '--reverse',
    '--topo-order',
    '--no-merges',
    '--format=%H%x00%s%x00%(trailers:key=Nipcat-Auto-Allowlist,valueonly,separator=%x2C)',
    `${base}..${ref}`,
    '--'
  )
  if (!log) {
    return []
  }
  return log
    .split('\n')
    .map((line) => {
      const [sha, subject, trailer = ''] = line.split('\0')
      return { sha, subject, trailer }
    })
    .filter(({ subject, trailer }) => subject !== cleanup && !trailer.split(',').includes('true'))
}

function enforceAllowlist() {
  const paths = git('ls-files', '-z', '--', '.github/workflows/').split('\0')
  for (const path of allowlist) {
    if (!paths.includes(path)) {
      throw new Error(`Missing required workflow: ${path}`)
    }
  }
  const remove = paths.filter((path) => /\.ya?ml$/i.test(path) && !allowlist.includes(path))
  if (remove.length) {
    git('--literal-pathspecs', 'rm', '-f', '--', ...remove)
    git('commit', '-m', cleanup, '-m', 'Nipcat-Auto-Allowlist: true')
  }
  console.log(`Removed ${remove.length} workflows outside the allowlist.`)
}

function compareStableTag(a, b) {
  const left = stableTag.exec(a)
  const right = stableTag.exec(b)
  if (!left || !right) {
    throw new Error('Expected stable upstream tag vX.Y.Z')
  }
  for (let i = 1; i <= 3; i++) {
    const difference = BigInt(left[i]) - BigInt(right[i])
    if (difference !== 0n) {
      return difference < 0n ? -1 : 1
    }
  }
  return 0
}

function checkTopology({ tag, sha }, target, to, upstreamMain) {
  try {
    const resolveMain = (ref) => git('rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`)
    const explicitMain = upstreamMain === undefined ? undefined : resolveMain(upstreamMain)
    const pairBase = git('merge-base', sha, to)
    if (pairBase === sha) {
      return
    }
    // Stable releases can fork from the same or successive points on upstream main.
    const main = explicitMain ?? resolveMain('refs/remotes/upstream/main')
    const baseAnchor = git('merge-base', sha, main)
    const targetAnchor = git('merge-base', to, main)
    if (
      !baseAnchor ||
      !targetAnchor ||
      !pairBase ||
      git('merge-base', baseAnchor, targetAnchor) !== baseAnchor ||
      git('merge-base', baseAnchor, pairBase) !== baseAnchor
    ) {
      throw new Error(`Unsafe upstream topology from ${tag} to ${target} on ${main}`)
    }
  } catch (error) {
    throw Object.assign(error, { exitCode: 4 })
  }
}

export function replay(target, { upstreamMain } = {}) {
  if (!stableTag.test(target)) {
    throw new Error('Expected stable upstream tag vX.Y.Z')
  }
  if (git('status', '--porcelain')) {
    throw new Error('Replay requires a clean worktree.')
  }
  const original = git('rev-parse', '--abbrev-ref', 'HEAD')
  const head = git('rev-parse', 'HEAD')
  const baseline = upstreamBaseline()
  const { tag, sha } = baseline
  if (compareStableTag(target, tag) < 0) {
    throw Object.assign(new Error(`Refusing target downgrade from ${tag} to ${target}`), {
      exitCode: 4
    })
  }
  const to = git('rev-parse', '--verify', `refs/tags/${target}^{commit}`)
  checkTopology(baseline, target, to, upstreamMain)
  const merge = git('rev-list', '--merges', '--max-count=1', `${sha}..${head}`)
  if (merge) {
    throw Object.assign(
      new Error(
        `Non-linear custom history at ${merge}. Rebase or cherry-pick locally onto ${target} and retain merge resolutions.`
      ),
      { exitCode: 3 }
    )
  }
  const commits = customCommits(sha, head)
  if (!commits.length) {
    throw new Error('Refusing empty custom replay.')
  }
  console.log(`Baseline ${tag} ${sha}, custom commits: ${commits.length}`)
  git('switch', '--detach', sha === to ? head : to)
  try {
    if (sha !== to) {
      for (const { sha: commit, subject } of commits) {
        try {
          git('cherry-pick', '--keep-redundant-commits', commit)
        } catch (cause) {
          const files = git('diff', '--name-only', '--diff-filter=U')
          if (!files) {
            throw cause
          }
          const conflicted = files.split('\n').filter(Boolean)
          const resolution = tryAutoResolveCherryPick(git, conflicted)
          if (resolution.resolved) {
            console.log(
              `Auto-resolved mechanical seam conflict at ${commit} (${subject}): ${resolution.files.join(', ')}`
            )
            git('-c', 'core.editor=true', 'cherry-pick', '--continue')
            continue
          }
          console.warn(`Auto-resolve skipped at ${commit} (${subject}): ${resolution.reason}`)
          throw Object.assign(new Error(`Conflict at ${commit} ${subject}\n${files}`), {
            exitCode: 2
          })
        }
      }
    }
    enforceAllowlist()
    console.log(`Candidate ${git('rev-parse', 'HEAD')}`)
  } catch (error) {
    if (existsSync(git('rev-parse', '--git-path', 'CHERRY_PICK_HEAD'))) {
      git('cherry-pick', '--abort')
    }
    if (original === 'HEAD') {
      git('switch', '--detach', head)
    } else {
      git('switch', original)
    }
    throw error
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: { 'upstream-main': { type: 'string' } }
    })
    replay(positionals[0], { upstreamMain: values['upstream-main'] })
  } catch (error) {
    console.error(error.message)
    process.exitCode =
      error.exitCode ?? (error.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE' ? 4 : 1)
  }
}
