import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { withRepositoryCreationLocks } from './lock'

it('serializes a common directory, releases after failure, and lets unrelated repositories run', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orca-creator-lock-'))
  const events: string[] = []
  let unblock!: () => void
  let started!: () => void
  const entered = new Promise<void>((resolve) => {
    started = resolve
  })
  const gate = new Promise<void>((resolve) => {
    unblock = resolve
  })
  try {
    const first = withRepositoryCreationLocks([join(root, 'a')], async () => {
      events.push('first')
      started()
      await gate
      events.push('end')
    })
    await entered
    const second = withRepositoryCreationLocks([join(root, 'a')], async () => {
      events.push('second')
    })
    await withRepositoryCreationLocks([join(root, 'b')], async () => {
      events.push('independent')
    })
    expect(events).toEqual(['first', 'independent'])
    unblock()
    await Promise.all([first, second])
    expect(events).toEqual(['first', 'independent', 'end', 'second'])
    await expect(
      withRepositoryCreationLocks([root], async () => {
        throw new Error('failure')
      })
    ).rejects.toThrow()
    await withRepositoryCreationLocks([root], async () => events.push('released'))
  } finally {
    unblock()
    await rm(root, { recursive: true, force: true })
  }
})
