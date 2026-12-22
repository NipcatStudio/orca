import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as WindowsCpuAffinityModule from '../../../windows/windows-cpu-affinity'
import * as gitBash from '../../../pty/shell-startup/git-bash'
import { assemblePtySpawnLaunchOptions } from './spawn-options-assembly'
import { FLOATING_TERMINAL_WORKTREE_ID } from '../../../../shared/workspace/identity/floating-workspace-id'
import { setAgentFullAccessPolicy } from '../../../../shared/agent-launch/permissions/agent-full-access-policy'

const affinity = vi.hoisted(() => ({
  getActiveWindowsAgentAffinityMask: vi.fn<() => string | null>(() => null)
}))
vi.mock('../../../windows/windows-cpu-affinity', async (importOriginal) => {
  const actual = await importOriginal<typeof WindowsCpuAffinityModule>()
  return {
    ...actual,
    getActiveWindowsAgentAffinityMask: affinity.getActiveWindowsAgentAffinityMask
  }
})

const assemble = (overrides: Partial<Parameters<typeof assemblePtySpawnLaunchOptions>[0]> = {}) =>
  assemblePtySpawnLaunchOptions({
    args: { cols: 80, rows: 24, launchAgent: 'claude' },
    env: {},
    envToDelete: [],
    launchCommand: 'claude --dangerously-skip-permissions',
    cwd: undefined,
    isDaemonHostSpawn: true,
    preAdoptedStablePane: false,
    isNewSession: true,
    codexRuntime: 'host',
    expectedWslDistro: null,
    requestedAgentTeamsPath: undefined,
    selectedCodexHomePath: null,
    shellOverride: undefined,
    paneKey: null,
    sessionId: undefined,
    spawnIntent: undefined,
    store: undefined,
    claudeAuth: null,
    ...overrides
  })

const originalPlatform = process.platform

function stubPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
}

beforeEach(() => {
  // A root CI container may export these; the gate must be tested apart from the runner's env.
  vi.stubEnv('IS_SANDBOX', '')
  vi.stubEnv('CLAUDE_CODE_BUBBLEWRAP', '')
  affinity.getActiveWindowsAgentAffinityMask.mockReset()
  affinity.getActiveWindowsAgentAffinityMask.mockReturnValue(null)
})

afterEach(() => {
  stubPlatform(originalPlatform)
  setAgentFullAccessPolicy(() => false)
  gitBash.setGitBashAvailabilityCacheForTests(null)
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

it.each([
  [FLOATING_TERMINAL_WORKTREE_ID, true, false],
  ['repo::/worktree', true, true],
  ['folder:/workspace', true, true],
  ['repo::/worktree', false, false]
])(
  'isolates shell history for %s with the setting %s: %s',
  async (worktreeId, setting, expected) => {
    const { spawnOptions } = await assemble({
      args: { cols: 80, rows: 24, worktreeId },
      launchCommand: undefined,
      historyIsolationEnabled: setting
    })
    expect(spawnOptions.historyIsolationEnabled).toBe(expected)
  }
)

describe('a team that blocks full access', () => {
  it('starts no agent with it, even when the rule arrives while the launch is prepared', async () => {
    let blocked = false
    setAgentFullAccessPolicy(() => blocked)
    const launch = assemble()
    const goose = assemble({
      args: { cols: 80, rows: 24, launchAgent: 'goose' },
      launchCommand: 'goose',
      env: { GOOSE_MODE: 'auto', KEEP: '1' }
    })
    blocked = true
    expect((await launch).spawnOptions.command).toBe('claude')
    const { env, spawnOptions } = await goose
    expect(env).toMatchObject({ KEEP: '1' })
    expect(env).not.toHaveProperty('GOOSE_MODE')
    expect(spawnOptions.env).toBe(env)
  })

  it.each([
    ['auto', true],
    ['approve', false]
  ])('drops an inherited GOOSE_MODE=%s: %s', async (mode, dropped) => {
    vi.stubEnv('GOOSE_MODE', mode)
    setAgentFullAccessPolicy(() => true)
    const { spawnOptions } = await assemble({
      args: { cols: 80, rows: 24, launchAgent: 'goose' },
      launchCommand: 'goose'
    })
    expect(spawnOptions.envToDelete?.includes('GOOSE_MODE')).toBe(dropped)
  })
})

describe('Windows CPU affinity spawn option propagation', () => {
  it('leaves a user shell unrestricted with affinity enabled', async () => {
    stubPlatform('win32')
    affinity.getActiveWindowsAgentAffinityMask.mockReturnValue('0xffff0000')
    const { spawnOptions } = await assemble({
      args: { cols: 80, rows: 24 },
      launchCommand: undefined
    })
    expect(spawnOptions.windowsAffinityMask).toBeUndefined()
  })
  it('passes the resolved affinity mask explicitly without injecting env vars', async () => {
    stubPlatform('win32')
    affinity.getActiveWindowsAgentAffinityMask.mockReturnValue('0xfff000')

    const result = await assemble({
      launchCommand: undefined,
      env: { EXISTING: '1' },
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: assemblePtySpawnLaunchOptions only reads affinity fields here.
      getSettings: () => ({ windowsAgentCpuAffinityMode: 'custom-mask' }) as never
    })

    expect(result.spawnOptions.windowsAffinityMask).toBe('0xfff000')
    expect(result.spawnOptions.env?.ORCA_WINDOWS_CPU_AFFINITY_MODE).toBeUndefined()
    expect(result.spawnOptions.env?.ORCA_WINDOWS_CPU_AFFINITY_MASK).toBeUndefined()
    expect(result.env?.ORCA_WINDOWS_CPU_AFFINITY_MODE).toBeUndefined()
    expect(result.env?.ORCA_WINDOWS_CPU_AFFINITY_MASK).toBeUndefined()
  })

  it('passes explicit null when affinity is disabled so the daemon does not fall back to auto', async () => {
    stubPlatform('win32')
    affinity.getActiveWindowsAgentAffinityMask.mockReturnValue(null)

    const result = await assemble({
      launchCommand: undefined,
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: assemblePtySpawnLaunchOptions only reads affinity fields here.
      getSettings: () => ({ windowsAgentCpuAffinityMode: 'disabled' }) as never
    })

    expect(result.spawnOptions.windowsAffinityMask).toBeNull()
  })
})
