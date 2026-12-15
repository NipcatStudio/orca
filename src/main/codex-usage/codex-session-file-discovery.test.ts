import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { listCodexSessionFiles } from './codex-session-file-discovery'

it('counts archived JSONL once per thread, preferring its live rollout and skipping compressed files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-usage-'))
  try {
    vi.stubEnv('ORCA_USER_DATA_PATH', root)
    vi.stubEnv('HOME', root)
    vi.stubEnv('USERPROFILE', root)
    const home = join(root, '.codex')
    const archived = join(home, 'archived_sessions')
    const sessions = join(home, 'sessions', '2026', '01', '01')
    await mkdir(archived, { recursive: true })
    await mkdir(sessions, { recursive: true })
    const first = '019fd532-7c11-7a90-b6de-4e1a2c3d5f60.jsonl'
    const second = '019fd532-7c11-7a90-b6de-4e1a2c3d5f61.jsonl'
    const live = join(sessions, `rollout-new-${first}`)
    const saved = join(archived, `rollout-old-${second}`)
    for (const path of [
      live,
      saved,
      join(archived, `rollout-old-${first}`),
      join(archived, 'other.jsonl.zst')
    ]) {
      await writeFile(path, '')
    }
    expect(await listCodexSessionFiles()).toEqual([saved, live])
  } finally {
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  }
})
