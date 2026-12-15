import { loadWindowsSecurityAsync } from '../../shared/secure-storage/windows-security-addon'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createAcpAgentConnection } from '../acp/process/acp-agent-connection'
import { JsonlRpcAgentConnection } from '../jsonl-rpc/agent-connection'
import { createClaudeCodeProcessSpawn } from '../claude/child-process/claude-agent-sdk-process-spawn'
import { spawnCodexAppServerConnection } from '../codex/app-server/codex-app-server-connection'
import { runCodexAppServerSession } from '../codex/app-server/codex-app-server-session'
import { WindowsProcessJob, readWindowsProcessAffinityMask } from '../windows/windows-process-job'
import {
  detectWindowsCpuTopology,
  setConfiguredWindowsCpuAffinity,
  WINDOWS_CPU_AFFINITY_MODE_ENV,
  WINDOWS_CPU_AFFINITY_MASK_ENV
} from '../windows/windows-cpu-affinity'
import { spawnManagedProviderProcess } from './managed-provider-process'
import { spawnProcess } from '@orca/process-host'

const launch = {
  command: process.execPath,
  args: [
    '-e',
    `
  const lines = require('node:readline').createInterface({input:process.stdin})
  lines.on('line', line=>{
    const {id}=JSON.parse(line)
    if(id!==undefined) console.log(JSON.stringify({id,result:process.pid}))
  })
  setTimeout(()=>process.exit(1),15000).unref()
`
  ]
}

describe.skipIf(process.platform !== 'win32')('direct Windows agent ownership', () => {
  beforeAll(async () => {
    await loadWindowsSecurityAsync()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    setConfiguredWindowsCpuAffinity(null)
  })

  it('holds the direct Codex, Pi RPC, ACP and SDK roots in separate jobs with the configured CPU set', async () => {
    vi.stubEnv(WINDOWS_CPU_AFFINITY_MODE_ENV, undefined)
    vi.stubEnv(WINDOWS_CPU_AFFINITY_MASK_ENV, undefined)
    const topology = detectWindowsCpuTopology()!
    const available = BigInt(topology.processAffinityMask) & BigInt(topology.systemAffinityMask)
    const mask =
      available && topology.groupCount === 1
        ? `0x${(available & -available).toString(16)}`
        : undefined
    setConfiguredWindowsCpuAffinity({
      windowsAgentCpuAffinityMode: 'custom-mask',
      windowsAgentCpuAffinityMask: mask
    })
    const jobs = vi.spyOn(WindowsProcessJob, 'create')
    const check = (pid: number | undefined): void => {
      expect(pid).toBeDefined()
      const result = jobs.mock.results.at(-1)
      if (result?.type !== 'return' || !result.value) {
        throw new Error('no direct job')
      }
      expect(result.value.holds(pid!)).toBe(true)
      if (mask) {
        expect(readWindowsProcessAffinityMask(pid!)?.processMask).toBe(mask)
      }
    }
    const codex = await spawnCodexAppServerConnection(launch)
    try {
      check(codex.pid)
    } finally {
      await codex.close()
    }
    const pi = new JsonlRpcAgentConnection(launch)
    try {
      check(pi.pid)
    } finally {
      await pi.close()
    }
    const acp = createAcpAgentConnection(launch)
    try {
      await acp.spawned
      check(acp.pid)
    } finally {
      await acp.close()
    }
    const sdk = createClaudeCodeProcessSpawn()
    sdk.spawn({ ...launch, env: process.env, signal: new AbortController().signal })
    try {
      await sdk.spawned
      check(sdk.pid)
    } finally {
      await sdk.managed?.close()
    }
    await runCodexAppServerSession(
      { ...launch, cliPath: null, timeoutMs: 5000 },
      async ({ request }) => {
        const pid = await request('pid')
        if (typeof pid !== 'number') {
          throw new Error('missing provider pid')
        }
        check(pid)
      }
    )
    expect(jobs.mock.results).toHaveLength(5)
  })

  it('leaves an externally contained server under one owner', async () => {
    const job = WindowsProcessJob.create()!
    const nested = vi.spyOn(WindowsProcessJob, 'create')
    const managed = spawnManagedProviderProcess(launch, {
      site: 'server',
      spawnImpl: (spec) => {
        const child = spawnProcess(spec)
        job.assign(child.pid!)
        return child
      }
    })
    try {
      expect(job.holds(managed.child.pid!)).toBe(true)
      expect(nested.mock.results).toHaveLength(0)
      expect(job.terminate()).toBe(true)
      await managed.exitPromise
    } finally {
      job.terminate()
      await managed.close()
    }
  })
})
