import { execFileSync } from 'node:child_process'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir, devNull } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { HandlerContext } from '../dispatch/dispatch'
import { peek } from './evidence'

let parent: string, root: string, base: string, head: string
function git(...args: string[]) {
  return execFileSync(
    'git',
    [
      '--no-optional-locks',
      '-C',
      root,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.autocrlf=false',
      '-c',
      `core.hooksPath=${devNull}`,
      ...args
    ],
    { encoding: 'utf8', windowsHide: true }
  ).trim()
}
beforeAll(() => {
  parent = mkdtempSync(join(tmpdir(), 'peek-'))
  root = join(parent, 'work tree')
  mkdirSync(root)
  git('init', '-q', '-b', 'topic')
  writeFileSync(join(root, 'code.txt'), 'old\n')
  git('add', 'code.txt')
  git('commit', '-qm', 'base')
  base = git('rev-parse', 'HEAD')
  writeFileSync(join(root, 'code.txt'), 'new\nsecond\n')
  writeFileSync(join(root, '.env.local'), 'sensitive-content')
  writeFileSync(join(root, 'private.KEY'), 'key-content')
  git('add', '-f', 'code.txt', '.env.local', 'private.KEY')
  git('update-index', '--add', '--cacheinfo', '160000', base, 'old-module')
  git('commit', '-qm', 'update')
  head = git('rev-parse', 'HEAD')
  git('update-index', '--force-remove', 'old-module')
  git('update-index', '--add', '--cacheinfo', '160000', base, 'new-module')
  mkdirSync(join(root, 'new-module'))
  writeFileSync(join(root, '.gitmodules'), '[submodule "config"]\n\tpath = configured-only\n')
  git('add', '.gitmodules')
  writeFileSync(join(root, 'code.txt'), 'checkout\nworking line\n')
  writeFileSync(join(root, 'build.log'), `old\n${'界'.repeat(30000)}\nlast line\n`)
  writeFileSync(join(parent, 'outside.txt'), 'outside')
  mkdirSync(join(parent, 'outside'))
  writeFileSync(join(parent, 'outside', 'source'), 'private')
  symlinkSync(
    join(parent, 'outside'),
    join(root, 'escape'),
    process.platform === 'win32' ? 'junction' : 'dir'
  )
  git('config', 'diff.external', 'must-never-run')
  git('config', 'core.fsmonitor', 'must-never-run')
  git('config', 'filter.custom.clean', 'must-never-run')
  git('config', 'filter.custom.required', 'true')
  writeFileSync(join(root, '.gitattributes'), 'code.txt filter=custom\n')
}, 30000)
afterAll(() => {
  if (parent) {
    rmSync(parent, { recursive: true, force: true })
  }
})

function run(args: Record<string, string | boolean>) {
  const client = {
    isRemote: false,
    async call() {
      return { result: { worktree: { hostId: 'local', path: root } } }
    }
  }
  return peek({
    flags: new Map(Object.entries({ worktree: root, ...args })),
    client: client as unknown as HandlerContext['client'],
    cwd: root,
    json: true
  })
}

it('reads an exact status and gitlink union without refreshing the index or invoking external drivers', async () => {
  const index = join(root, '.git', 'index')
  const contents = readFileSync(index)
  const modified = statSync(index).mtimeMs
  const data = JSON.parse(await run({ status: true, worktree: 'id:tree' }))
  expect(data.status).toMatchObject({
    branch: 'topic',
    head,
    staged: 3,
    unstaged: 1,
    untracked: 3,
    submodules: [
      { path: 'old-module', head: base },
      { path: 'new-module', index: [base] },
      { path: 'configured-only', configured: true }
    ]
  })
  expect(statSync(index).mtimeMs).toBe(modified)
  expect(readFileSync(index)).toEqual(contents)
  expect(git('rev-parse', 'HEAD')).toBe(head)
})

it('reads historical lines and a range without exposing sensitive patch contents', async () => {
  const data = JSON.parse(
    await run({ rev: 'HEAD', diff: 'HEAD~1..HEAD', file: 'code.txt', start: '2', end: '2' })
  )
  expect(data).toMatchObject({ rev: head, file: 'second\n', truncated: false })
  expect(data.diff).toContain('+new')
  expect(data.diff).not.toMatch(/sensitive-content|key-content|\.env|private\.KEY/)
  expect(JSON.parse(await run({ file: 'code.txt', start: '2', end: '2' })).file).toBe(
    'working line\n'
  )
})

it.each([
  '../outside.txt',
  '..\\outside.txt',
  'escape/source',
  '.env.local',
  'private.KEY',
  'x.pem',
  '.git/config',
  'code.txt:stream'
])('denies %s', async (file) => {
  await expect(run({ file, start: '1', end: '2' })).rejects.toMatchObject({
    code: 'invalid_argument'
  })
})

it('denies outside absolute logs, Git options, and unsafe historical paths', async () => {
  await expect(run({ 'log-file': join(parent, 'outside.txt'), tail: '1' })).rejects.toMatchObject({
    code: 'invalid_argument'
  })
  await expect(run({ rev: '--help' })).rejects.toThrow('Invalid revision')
  await expect(run({ diff: 'HEAD..--output=owned' })).rejects.toThrow('Invalid revision')
  await expect(run({ rev: 'HEAD', file: 'private.KEY', start: '1', end: '1' })).rejects.toThrow(
    'Unsafe evidence path'
  )
})

it('keeps log suffixes and counts all UTF-8 bytes across read boundaries', async () => {
  const raw = await run({ 'log-file': join(root, 'build.log'), tail: '2', 'max-bytes': '128' })
  expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(128)
  expect(JSON.parse(raw)).toMatchObject({
    truncated: true,
    totalBytes: 90011,
    log: expect.stringMatching(/^界+\nlast line\n$/)
  })
})

it('caps oversized budgets and defaults while preserving the first source lines', async () => {
  for (const [cap, limit] of [
    ['999999', 32768],
    ['', 12288]
  ] as const) {
    const raw = await run({
      file: 'build.log',
      start: '1',
      end: '2',
      ...(cap ? { 'max-bytes': cap } : {})
    })
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(limit)
    expect(JSON.parse(raw)).toMatchObject({
      truncated: true,
      totalBytes: 90005,
      file: expect.stringMatching(/^old\n界+$/)
    })
  }
})
