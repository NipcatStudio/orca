import type { WindowsCpuTopology } from '@orca/windows-security'
import { loadWindowsSecurity } from '../../shared/secure-storage/windows-security-addon'
import {
  readWindowsCpuAffinityConfig,
  resolveWindowsCpuAffinity,
  WINDOWS_CPU_AFFINITY_MASK_ENV,
  WINDOWS_CPU_AFFINITY_MODE_ENV,
  type ResolvedWindowsCpuAffinity,
  type WindowsCpuAffinityMode
} from './windows-cpu-affinity-policy'

export {
  affinityMaskToCpuIndices,
  formatAffinityMaskHex,
  normalizeWindowsCpuAffinityMode,
  parseCpuMaskOrList,
  readWindowsCpuAffinityConfig,
  resolveWindowsCpuAffinity,
  WINDOWS_CPU_AFFINITY_MASK_ENV,
  WINDOWS_CPU_AFFINITY_MODE_ENV,
  type ResolvedWindowsCpuAffinity,
  type WindowsCpuAffinityConfig,
  type WindowsCpuAffinityMode
} from './windows-cpu-affinity-policy'

let cachedTopology: WindowsCpuTopology | null | undefined
let configuredSettings: {
  windowsAgentCpuAffinityMode?: WindowsCpuAffinityMode
  windowsAgentCpuAffinityMask?: string
} | null = null

export function setConfiguredWindowsCpuAffinity(
  settings: {
    windowsAgentCpuAffinityMode?: WindowsCpuAffinityMode
    windowsAgentCpuAffinityMask?: string
  } | null
): void {
  configuredSettings = settings
}

export function resetWindowsCpuAffinityCacheForTests(): void {
  cachedTopology = undefined
  configuredSettings = null
}

/** Detects Windows CPU topology via native GetLogicalProcessorInformationEx; null off Windows or if unavailable. */
export function detectWindowsCpuTopology(
  platform: NodeJS.Platform = process.platform
): WindowsCpuTopology | null {
  if (platform !== 'win32') {
    return null
  }
  if (cachedTopology !== undefined) {
    return cachedTopology
  }
  try {
    const security = loadWindowsSecurity()
    if ('error' in security || !security.addon.hasNativeExport('detectCpuTopology')) {
      cachedTopology = null
      return null
    }
    cachedTopology = security.addon.detectCpuTopology()
    return cachedTopology
  } catch {
    cachedTopology = null
    return null
  }
}

export function resolveActiveWindowsCpuAffinity(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): ResolvedWindowsCpuAffinity {
  if (platform !== 'win32') {
    return { mode: 'disabled', mask: null, reason: 'non-windows', cpuIndices: [] }
  }
  const config = readWindowsCpuAffinityConfig(env, configuredSettings ?? undefined)
  if (config.mode === 'disabled') {
    return { mode: 'disabled', mask: null, reason: 'disabled', cpuIndices: [] }
  }
  const topology = detectWindowsCpuTopology(platform)
  if (!topology) {
    return {
      mode: config.mode,
      mask: null,
      reason: 'topology-unavailable',
      cpuIndices: []
    }
  }
  return resolveWindowsCpuAffinity(topology, config)
}

export function buildWindowsCpuAffinityEnvOverrides(
  settings?: {
    windowsAgentCpuAffinityMode?: WindowsCpuAffinityMode
    windowsAgentCpuAffinityMask?: string
  },
  baseEnv: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const overrides: Record<string, string> = {}
  if (!settings) {
    return overrides
  }
  if (settings.windowsAgentCpuAffinityMode && !baseEnv[WINDOWS_CPU_AFFINITY_MODE_ENV]?.trim()) {
    overrides[WINDOWS_CPU_AFFINITY_MODE_ENV] = settings.windowsAgentCpuAffinityMode
  }
  if (
    settings.windowsAgentCpuAffinityMask?.trim() &&
    !baseEnv[WINDOWS_CPU_AFFINITY_MASK_ENV]?.trim()
  ) {
    overrides[WINDOWS_CPU_AFFINITY_MASK_ENV] = settings.windowsAgentCpuAffinityMask.trim()
  }
  return overrides
}

/** Merges spawn-level env (carrying GlobalSettings across daemon IPC) while keeping host env higher priority. */
export function mergeWindowsCpuAffinityEnv(
  spawnEnv: Record<string, string | undefined> | undefined,
  hostEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  if (!spawnEnv) {
    return hostEnv
  }
  return {
    ...spawnEnv,
    ...(hostEnv[WINDOWS_CPU_AFFINITY_MODE_ENV]?.trim()
      ? { [WINDOWS_CPU_AFFINITY_MODE_ENV]: hostEnv[WINDOWS_CPU_AFFINITY_MODE_ENV] }
      : {}),
    ...(hostEnv[WINDOWS_CPU_AFFINITY_MASK_ENV]?.trim()
      ? { [WINDOWS_CPU_AFFINITY_MASK_ENV]: hostEnv[WINDOWS_CPU_AFFINITY_MASK_ENV] }
      : {})
  }
}

export function getActiveWindowsAgentAffinityMask(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string | null {
  return resolveActiveWindowsCpuAffinity(env, platform).mask
}
