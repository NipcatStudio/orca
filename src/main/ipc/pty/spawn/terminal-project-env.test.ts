import { afterEach, describe, expect, it } from 'vitest'
import { injectTerminalProjectEnv } from './terminal-project-env'

const originalPlatform = process.platform

describe('injectTerminalProjectEnv', () => {
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
  })

  it('does not pollute terminal shell env with Windows CPU affinity overrides', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    const env = { EXISTING: '1' }
    const spawnOptions: { env?: Record<string, string> } = { env: { ...env } }

    await injectTerminalProjectEnv({
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: affinity injection previously read only getSettings from the store.
      store: {
        getSettings: () => ({
          windowsAgentCpuAffinityMode: 'custom-mask',
          windowsAgentCpuAffinityMask: '12-23'
        })
      } as never,
      worktreeId: undefined,
      spawnOptions,
      env
    })

    expect(spawnOptions.env).toEqual({ EXISTING: '1' })
    expect(env).toEqual({ EXISTING: '1' })
  })
})
