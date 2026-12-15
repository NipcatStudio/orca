import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'

function repo() {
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
  const replay = () => run('nipcat-sync-replay.mjs', 'v1.4.310')
  git('init', '-q', '-b', 'upstream')
  git('config', 'core.autocrlf', 'false')
  const workflows = '.github/workflows/'
  mkdirSync(join(cwd, workflows), { recursive: true })
  for (let n = 0; n < 59; n++) {
    write(`${workflows + n}.yml`, 'legacy')
  }
  write('source', 'base')
  commit('base')
  git('tag', '-a', 'v1.4.309', '-m', 'stable')
  write(`${workflows}0.yml`, 'changed')
  write(`${workflows}new.yaml`, 'added')
  write('source', 'upstream')
  commit('feat: upstream only')
  git('tag', 'v1.4.310')
  git('switch', '-qc', 'custom', 'v1.4.309')
  return { cwd, git, write, commit, replay, run, workflows, env }
}

it('replays both sides of a fork tag and regenerates the workflow deletion after upstream edits', () => {
  const { cwd, git, write, commit, replay, workflows, run, env } = repo()
  const allowed = ['nipcat-macos-backfill.yml', 'nipcat-release.yml', 'sync-upstream.yml']
  for (const name of allowed) {
    write(workflows + name, 'custom')
  }
  commit('feat: custom workflows')
  git('tag', 'v1.4.309-nipcat.8')
  write('custom', 'retained')
  commit('fix: retain custom code')
  git('rm', '-q', `${workflows}[0-9]*.yml`)
  commit('legacy cleanup', '-m', 'Nipcat-Auto-Allowlist: true')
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

it('rejects merge commits before switching away from the custom branch', () => {
  const { git, write, commit, replay } = repo()
  git('switch', '-qc', 'feature')
  write('custom', 'feature')
  commit('feat: side branch')
  git('switch', '-q', 'custom')
  git('merge', '--no-ff', '-m', 'retain merge resolution', 'feature')
  const head = git('rev-parse', 'HEAD')
  const result = replay()
  expect(result.status).toBe(3)
  expect(result.stderr).toContain(`Non-linear custom history at ${head}`)
  expect(git('branch', '--show-current')).toBe('custom')
  expect(git('status', '--porcelain')).toBe('')
}, 60000)
