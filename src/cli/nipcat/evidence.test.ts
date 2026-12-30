import type * as FsPromises from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir, devNull } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type { HandlerContext } from '../dispatch/dispatch'
import { peek } from './evidence'
import { localFile, localRoot } from './evidence-paths'
import { rows, sample, type Git } from './git-stream'

const race = vi.hoisted(() => ({ onOpen: undefined as (() => void) | undefined, unc: false }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof FsPromises>()
  return {
    ...fs,
    realpath: (path: string) => (race.unc ? Promise.resolve('//share/remote') : fs.realpath(path)),
    open: (path: string, flags: number) => {
      race.onOpen?.()
      return fs.open(path, flags)
    }
  }
})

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
  writeFileSync(
    join(root, 'large.txt'),
    `first\n${'a'.repeat(900000)}\nthird\n${'b'.repeat(900000)}`
  )
  git('add', 'code.txt', 'large.txt')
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
  const actualIndex = readFileSync(index)
  expect(actualIndex.length).toBe(contents.length)
  expect(actualIndex.equals(contents)).toBe(true)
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

it('rejects shares both before and after resolving a local root', async () => {
  await expect(localRoot('//share/remote')).rejects.toThrow('local path')
  race.unc = true
  try {
    await expect(localRoot(root)).rejects.toThrow('local path')
  } finally {
    race.unc = false
  }
})

it('rejects a replaced parent even when the same file id survives the swap', async () => {
  const dir = join(root, 'before')
  const moved = join(root, 'moved')
  mkdirSync(dir)
  writeFileSync(join(dir, 'file'), 'sample')
  race.onOpen = () => {
    renameSync(dir, moved)
    mkdirSync(dir)
    renameSync(join(moved, 'file'), join(dir, 'file'))
  }
  try {
    await expect(localFile(root, 'before/file')).rejects.toThrow('File changed during open')
  } finally {
    race.onOpen = undefined
  }
})

it('rejects a different file swapped in at open', async () => {
  const name = join(root, 'swap')
  writeFileSync(name, 'sample')
  race.onOpen = () => {
    renameSync(name, join(root, 'saved'))
    writeFileSync(name, 'unexpected')
  }
  try {
    await expect(localFile(root, 'swap')).rejects.toThrow('File changed during open')
  } finally {
    race.onOpen = undefined
  }
})

it('bounds historical reads and stops after the requested lines', async () => {
  const raw = await run({
    rev: 'HEAD',
    file: 'large.txt',
    start: '2',
    end: '2',
    'max-bytes': '160'
  })
  expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(160)
  expect(JSON.parse(raw)).toMatchObject({
    truncated: true,
    totalBytes: 900041,
    file: expect.stringMatching(/^a+$/)
  })
  expect(JSON.parse(await run({ rev: 'HEAD', file: 'large.txt', start: '3', end: '3' })).file).toBe(
    'third\n'
  )
})

it('parses split zero-terminated records and counts discarded diff bytes', async () => {
  const records: string[] = []
  const bytes = Buffer.from('one\0界\0')
  const git: Git = async (_args, options) => {
    for (const b of bytes) {
      options?.consume?.(Buffer.from([b]))
    }
    return ''
  }
  await rows(git, [], (row) => records.push(row))
  expect(records).toEqual(['one', '界'])
  expect(await sample(git, [], 3)).toEqual({ text: 'one', bytes: 8 })
})

it('keeps the head and index union when .gitmodules exceeds its cap', async () => {
  const path = join(root, '.gitmodules')
  const old = readFileSync(path)
  writeFileSync(path, `#${'x'.repeat(256 * 1024)}`)
  try {
    const data = JSON.parse(await run({ status: true }))
    expect(data).toMatchObject({
      truncated: true,
      status: {
        gitmodulesTruncated: true,
        submodules: [{ path: 'old-module' }, { path: 'new-module' }]
      }
    })
  } finally {
    writeFileSync(path, old)
  }
})

it('fits empty selections and all metadata inside a 48-byte JSON wire limit', async () => {
  writeFileSync(join(root, 'empty.log'), '')
  const raw = await run({
    'max-bytes': '48',
    rev: 'HEAD',
    status: true,
    file: 'code.txt',
    start: '30',
    end: '31',
    'log-file': 'empty.log',
    tail: '1',
    diff: 'HEAD..HEAD'
  })
  expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(48)
  expect(JSON.parse(raw)).toEqual({ truncated: true, totalBytes: expect.any(Number) })
})
