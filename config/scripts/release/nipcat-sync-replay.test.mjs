import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'

const allowed = ['nipcat-macos-backfill.yml', 'nipcat-release.yml', 'sync-upstream.yml']
const upstreamMain = 'refs/remotes/upstream/main'

function initRepo() {
  const cwd = mkdtempSync(join(tmpdir(), 'nipcat-replay-'))
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }))
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'WAIXv',
    GIT_COMMITTER_NAME: 'WAIXv',
    GIT_AUTHOR_EMAIL: '93478503+WAIXv@users.noreply.github.com',
    GIT_COMMITTER_EMAIL: '93478503+WAIXv@users.noreply.github.com'
  }
  for (const key of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE']) {
    delete env[key]
  }
  const options = { cwd, env, encoding: 'utf8', windowsHide: true }
  const git = (...args) => execFileSync('git', args, options).trim()
  const write = (path, text) => writeFileSync(join(cwd, path), `${text}\n`)
  const commit = (...args) => {
    git('add', '.')
    git('commit', '-qm', ...args)
    return git('rev-parse', 'HEAD')
  }
  const run = (script, ...args) =>
    spawnSync(process.execPath, [join(import.meta.dirname, script), ...args], {
      ...options,
      input: ''
    })
  const replay = (target = 'v1.4.310', ...args) => run('nipcat-sync-replay.mjs', target, ...args)
  git('init', '-q', '-b', 'upstream')
  git('config', 'core.autocrlf', 'false')
  const workflows = '.github/workflows/'
  mkdirSync(join(cwd, workflows), { recursive: true })
  for (let n = 0; n < 59; n++) {
    write(`${workflows + n}.yml`, 'legacy')
  }
  write('source', 'base')
  commit('base')
  return { cwd, git, write, commit, replay, run, workflows, env }
}

function repo() {
  const fixture = initRepo()
  const { git, write, commit, workflows } = fixture
  git('tag', '-a', 'v1.4.309', '-m', 'stable')
  write(`${workflows}0.yml`, 'changed')
  write(`${workflows}new.yaml`, 'added')
  write('source', 'upstream')
  commit('feat: upstream only')
  git('tag', 'v1.4.310')
  git('switch', '-qc', 'custom', 'v1.4.309')
  return fixture
}

function fishbone({ sameAnchor = false } = {}) {
  const fixture = initRepo()
  const { git, write, commit, workflows } = fixture
  const release = (tag) => {
    write('package.json', JSON.stringify({ version: tag.slice(1) }))
    commit(`release: ${tag}`)
    git('tag', '-a', tag, '-m', 'stable')
  }
  write('package.json', '{"version":"1.4.300"}')
  const anchor = commit('upstream anchor')
  if (sameAnchor) {
    git('switch', '-q', '--detach', anchor)
    write('shared', 'stable')
    const shared = commit('shared stabilization')
    release('v1.4.305')
    git('switch', '-q', '--detach', shared)
    release('v1.4.306')
  } else {
    write(`${workflows}0.yml`, 'changed')
    write(`${workflows}new.yaml`, 'added')
    commit('advance main')
    write('fix', 'upstream')
    const fix = commit('upstream fix')
    git('switch', '-q', '--detach', anchor)
    git('cherry-pick', fix)
    release('v1.4.309')
    git('switch', '-q', '--detach', 'upstream')
    release('v1.4.311')
  }
  git('update-ref', upstreamMain, 'upstream')
  git('switch', '-qc', 'custom', sameAnchor ? 'v1.4.305' : 'v1.4.309')
  return fixture
}

function addCustomCommits({ write, commit, git, workflows }) {
  for (const name of allowed) {
    write(workflows + name, 'custom')
  }
  commit('feat: custom workflows')
  git('tag', 'v1.4.309-nipcat.8')
  write('custom', 'retained')
  commit('fix: retain custom code')
  git('rm', '-q', `${workflows}[0-9]*.yml`)
  commit('legacy cleanup', '-m', 'Nipcat-Auto-Allowlist: true')
}

it('replays both sides of a fork tag and regenerates the workflow deletion after upstream edits', () => {
  const fixture = repo()
  const { cwd, git, replay, workflows, run, env } = fixture
  addCustomCommits(fixture)
  const result = replay()
  console.log(result.stdout)
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain('Baseline v1.4.309 ')
  expect(result.stdout).toContain('custom commits: 2')
  expect(result.stdout).toContain('Removed 60 workflows')
  expect(readFileSync(join(cwd, 'custom'), 'utf8').trim()).toBe('retained')
  expect(readdirSync(join(cwd, workflows)).sort()).toEqual(allowed)
  console.log('Final workflows:', allowed.join(', '))
  expect(git('log', '--format=%s', 'v1.4.310..HEAD').split('\n')).toEqual([
    'chore(ci): enforce Nipcat workflow allowlist',
    'fix: retain custom code',
    'feat: custom workflows'
  ])
  expect(git('log', '-1', '--format=%b')).toBe('Nipcat-Auto-Allowlist: true')
  env.TAG = 'v1.4.310-nipcat.1'
  const notes = run('nipcat-release-notes.mjs')
  expect(notes.status, notes.stderr).toBe(0)
  expect(notes.stdout).toContain('retain custom code')
  expect(notes.stdout).not.toContain('upstream only')
  expect(git('status', '--porcelain')).toBe('')
}, 60000)

it('replays only custom commits across stable branches cut from successive main anchors', () => {
  const fixture = fishbone()
  const { cwd, git, write, replay, workflows, run } = fixture
  // The privacy gate requires all protected paths to exist in the candidate.
  for (const path of [
    'connectors/orca-discord-connector/index.js',
    'src/main/gemini-web-connector/index.ts',
    'src/main/local-bridge-connector/index.ts',
    'src/shared/history-swipe/index.ts',
    'src/shared/updater/release-channel.ts',
    'src/main/window/main-window/main-window-swipe-navigation.ts',
    'src/main/updater/mac-install/macos-squirrel-signature.ts',
    'src/main/updater/releases/updater-github-private-releases.ts',
    'src/main/updater/releases/updater-github-private-assets.ts',
    'src/main/updater/releases/updater-github-private-feed-server.ts'
  ]) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true })
    write(path, 'export {}')
  }
  addCustomCommits(fixture)
  git('update-ref', '-d', upstreamMain)
  const result = replay('v1.4.311', '--upstream-main', 'refs/heads/upstream')
  expect(result.status, result.stderr).toBe(0)
  expect(JSON.parse(git('show', 'HEAD:package.json')).version).toBe('1.4.311')
  expect(git('show', 'HEAD:custom')).toBe('retained')
  expect(readdirSync(join(cwd, workflows)).sort()).toEqual(allowed)
  expect(git('log', '--format=%s', 'v1.4.311..HEAD').split('\n')).toEqual([
    'chore(ci): enforce Nipcat workflow allowlist',
    'fix: retain custom code',
    'feat: custom workflows'
  ])
  const privacy = run('nipcat-privacy-gate.mjs', '--base', 'refs/tags/v1.4.311')
  expect(privacy.status, privacy.stderr).toBe(0)
  expect(privacy.stdout).toContain('zero sensitive matches')
}, 60000)

it('accepts a shared stabilization commit after the same main anchor', () => {
  const { git, write, commit, replay, workflows } = fishbone({ sameAnchor: true })
  for (const name of allowed) {
    write(workflows + name, 'custom')
  }
  commit('feat: custom workflows')
  const result = replay('v1.4.306')
  expect(result.status, result.stderr).toBe(0)
  expect(JSON.parse(git('show', 'HEAD:package.json')).version).toBe('1.4.306')
  expect(git('log', '--format=%s', 'v1.4.306..HEAD').split('\n')).toEqual([
    'chore(ci): enforce Nipcat workflow allowlist',
    'feat: custom workflows'
  ])
}, 60000)

function expectTopologyBlock({ git, replay }, ...args) {
  const head = git('rev-parse', 'HEAD')
  const result = replay(...args)
  expect(result.status, result.stderr).toBe(4)
  expect(git('rev-parse', 'HEAD')).toBe(head)
  expect(git('branch', '--show-current')).toBe('custom')
  expect(git('status', '--porcelain')).toBe('')
  return result.stderr
}

it('rejects numeric downgrades even when the target descends from the baseline', () => {
  const fixture = fishbone()
  const { git, write, commit } = fixture
  git('switch', '-qC', 'custom', 'v1.4.311')
  expect(expectTopologyBlock(fixture, 'v1.4.309')).toContain(
    'Refusing target downgrade from v1.4.311 to v1.4.309'
  )
  write('source', 'custom')
  commit('feat: custom')
  git('tag', 'v1.4.99')
  expectTopologyBlock(fixture, 'v1.4.99')
}, 60000)

it('rejects a newer tag from an earlier main anchor or an unrelated history', () => {
  const fixture = fishbone()
  const { git, write, commit } = fixture
  git('switch', '-q', '--detach', git('rev-list', '--max-parents=0', 'upstream'))
  write('source', 'earlier cut')
  commit('release from an older main anchor')
  git('tag', 'v1.4.312')
  git('switch', '-q', '--orphan', 'unrelated')
  git('commit', '-q', '--allow-empty', '-m', 'unrelated')
  git('tag', 'v1.4.313')
  git('switch', '-q', 'custom')
  expectTopologyBlock(fixture, 'v1.4.312')
  expectTopologyBlock(fixture, 'v1.4.313')
}, 60000)

it('requires a resolvable main for divergent tags and honors explicit refs on linear history', () => {
  const fixture = fishbone()
  fixture.git('update-ref', '-d', upstreamMain)
  expectTopologyBlock(fixture, 'v1.4.311')
  expectTopologyBlock(repo(), 'v1.4.310', '--upstream-main', 'refs/heads/missing')
}, 60000)

it('rejects an empty replay and restores the branch with the failing commit and file identified', () => {
  const { git, write, commit, replay } = repo()
  write('automatic', 'ignored')
  commit('chore(ci): enforce Nipcat workflow allowlist')
  expect(replay().stderr).toContain('Refusing empty')
  write('source', 'custom')
  const sha = commit('fix: custom source')
  const result = replay()
  console.log(result.stderr)
  expect(result.status).toBe(2)
  expect(result.stderr).toContain(`Conflict at ${sha} fix: custom source\nsource`)
  expect(git('rev-parse', 'HEAD')).toBe(sha)
  expect(git('branch', '--show-current')).toBe('custom')
  expect(git('status', '--porcelain')).toBe('')
  console.log('Conflict exit', result.status, 'original HEAD restored and worktree clean')
}, 60000)

it('blocks replay and privacy scanning when the fork tag implies a missing upstream baseline', () => {
  const { git, write, commit, replay, run } = repo()
  git('tag', 'v1.4.214')
  git('tag', '-d', 'v1.4.309')
  write('custom', 'retained')
  const head = commit('feat: custom source')
  git('tag', 'v1.4.309-nipcat.9')
  for (const result of [replay(), run('nipcat-privacy-gate.mjs')]) {
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Missing upstream baseline tag v1.4.309')
  }
  expect(git('rev-parse', 'HEAD')).toBe(head)
}, 60000)

it.each([
  ['v1.4.310', repo],
  ['v1.4.311', fishbone]
])(
  'rejects merge commits before leaving the custom branch for %s',
  (target, setup) => {
    const { git, write, commit, replay } = setup()
    git('switch', '-qc', 'feature')
    write('custom', 'feature')
    commit('feat: side branch')
    git('switch', '-q', 'custom')
    git('merge', '--no-ff', '-m', 'retain merge resolution', 'feature')
    const head = git('rev-parse', 'HEAD')
    const result = replay(target)
    expect(result.status).toBe(3)
    expect(result.stderr).toContain(`Non-linear custom history at ${head}`)
    expect(git('rev-parse', 'HEAD')).toBe(head)
    expect(git('branch', '--show-current')).toBe('custom')
    expect(git('status', '--porcelain')).toBe('')
  },
  60000
)
