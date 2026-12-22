import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runRefsHelper } from './refs-cow-helper'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
})
describe.skipIf(process.platform !== 'win32')('native helper path and process safety', () => {
  async function setup() {
    const root = await mkdtemp(join(tmpdir(), 'orca-refs-helper-'))
    roots.push(root)
    const source = join(root, 'source.txt'),
      target = join(root, 'target.txt'),
      fileListPath = join(root, 'files.ndjson')
    await writeFile(source, 'tiny')
    const run = async (sourcePath = source, targetPath = target) => {
      await writeFile(fileListPath, `${JSON.stringify({ sourcePath, targetPath })}\n`)
      return runRefsHelper('clone', { clusterSizeBytes: 4096, totalFiles: 1, fileListPath })
    }
    return { root, source, target, run }
  }
  it('preserves an existing destination and retains Win32 CREATE_NEW error', async () => {
    const value = await setup()
    await writeFile(value.target, 'existing')
    await expect(value.run()).rejects.toMatchObject({ details: { win32Error: 80 } })
    expect(await readFile(value.target, 'utf8')).toBe('existing')
  })
  it('rejects an intermediate junction without writing through it', async () => {
    const value = await setup()
    const actual = join(value.root, 'actual'),
      link = join(value.root, 'link')
    await mkdir(actual)
    await symlink(actual, link, 'junction')
    await expect(value.run(value.source, join(link, 'target.txt'))).rejects.toThrow(
      /Unsafe ancestor/
    )
    await expect(readFile(join(actual, 'target.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('kills and waits for the helper on timeout', async () => {
    const value = await setup()
    await expect(
      runRefsHelper(
        'probe',
        { sourcePath: value.source, targetPath: value.target },
        { timeoutMs: 1 }
      )
    ).rejects.toMatchObject({ code: 'creator_timeout' })
  })
})
