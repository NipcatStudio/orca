import '../../pty-subprocess/testing/mock-descendant-sweep'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DaemonPtyAdapter } from '../../providers/adapter/daemon-pty-adapter'
import { DaemonServer } from '../daemon-server'
import { getDaemonSocketPath } from '../../launch/daemon-spawner'
import type { SubprocessHandle } from '../../sessions/session-subprocess-handle'

function createMockSubprocess(pid: number): SubprocessHandle {
  let notifyExit: ((code: number) => void) | null = null
  const exit = (): void => notifyExit?.(0)
  return {
    pid,
    getForegroundProcess: () => null,
    write() {},
    resize() {},
    kill: exit,
    terminateOwnedTree: () => 'unavailable' as const,
    forceKill: exit,
    signal() {},
    onData() {},
    onExit(callback) {
      notifyExit = callback
    },
    dispose() {}
  }
}

describe('daemon PTY Windows affinity propagation', () => {
  let dir: string | undefined
  let server: DaemonServer | undefined
  let adapter: DaemonPtyAdapter | undefined

  afterEach(async () => {
    adapter?.dispose()
    await server?.shutdown()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('forwards explicit masks and null without fabricating a default for absent values', async () => {
    dir = mkdtempSync(join(tmpdir(), 'daemon-pty-affinity-'))
    const socketPath = getDaemonSocketPath(dir)
    const tokenPath = join(dir, 'daemon.token')
    const spawnOptions: Record<string, unknown>[] = []
    let nextPid = 45_000
    server = new DaemonServer({
      socketPath,
      tokenPath,
      spawnSubprocess: (opts) => {
        spawnOptions.push(opts)
        nextPid += 1
        return createMockSubprocess(nextPid)
      },
      hostTerminalLedgerDir: join(dir, 'terminals')
    })
    await server.start()
    adapter = new DaemonPtyAdapter({ socketPath, tokenPath })

    await adapter.spawn({
      sessionId: 'affinity-disabled',
      isNewSession: true,
      cols: 80,
      rows: 24,
      launchAgent: 'codex',
      windowsAffinityMask: null
    })
    expect(spawnOptions.at(-1)).toMatchObject({ windowsAffinityMask: null })

    await adapter.spawn({
      sessionId: 'affinity-mask',
      isNewSession: true,
      cols: 80,
      rows: 24,
      launchAgent: 'codex',
      windowsAffinityMask: '0xfff000'
    })
    expect(spawnOptions.at(-1)).toMatchObject({ windowsAffinityMask: '0xfff000' })

    await adapter.spawn({
      sessionId: 'interactive',
      windowsAffinityMask: '0xfff000',
      isNewSession: true,
      cols: 80,
      rows: 24
    })
    expect(spawnOptions.at(-1)).not.toHaveProperty('windowsAffinityMask')
  })
})
