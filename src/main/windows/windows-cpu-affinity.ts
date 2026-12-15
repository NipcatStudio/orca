import type { WindowsCpuTopology } from '@orca/windows-security'
import { loadedWindowsSecurity } from '../../shared/secure-storage/windows-security-addon'
import {
  readWindowsCpuAffinityConfig,
  resolveWindowsCpuAffinity,
  type ResolvedWindowsCpuAffinity,
  type WindowsCpuAffinityMode
} from '../../shared/settings/windows-cpu-affinity-policy'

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
} from '../../shared/settings/windows-cpu-affinity-policy'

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
    const security = loadedWindowsSecurity()
    if (!security || !security.addon.hasNativeExport('detectCpuTopology')) {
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

export function getActiveWindowsAgentAffinityMask(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string | null {
  return resolveActiveWindowsCpuAffinity(env, platform).mask
}
