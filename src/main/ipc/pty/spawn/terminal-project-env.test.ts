import { afterEach, describe, expect, it } from 'vitest'
import { injectTerminalProjectEnv, resolveTerminalProjectEnv } from './terminal-project-env'

const originalPlatform = process.platform

describe('injectTerminalProjectEnv', () => {
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
  })

  it('does not pollute terminal shell env with Windows CPU affinity overrides', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    const env = { EXISTING: '1' }
    const spawnOptions: { env?: Record<string, string> } = { env: { ...env } }

    const projectEnv = await resolveTerminalProjectEnv(
      {
        getSettings: () => ({
          windowsAgentCpuAffinityMode: 'custom-mask',
          windowsAgentCpuAffinityMask: '12-23'
        })
      },
      undefined
    )
    injectTerminalProjectEnv(projectEnv, spawnOptions, env)

    expect(spawnOptions.env).toEqual({ EXISTING: '1' })
    expect(env).toEqual({ EXISTING: '1' })
  })
})
