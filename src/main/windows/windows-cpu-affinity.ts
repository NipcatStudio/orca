import type { WindowsCpuTopology } from '@orca/windows-security'
import { loadWindowsSecurity } from '../../shared/secure-storage/windows-security-addon'

export type WindowsCpuAffinityMode = 'auto-non-ccd0' | 'custom-mask' | 'disabled'

export type WindowsCpuAffinityConfig = {
  mode: WindowsCpuAffinityMode
  customMask?: string
}

export type ResolvedWindowsCpuAffinity = {
  mode: WindowsCpuAffinityMode
  mask: string | null
  reason: string
  cpuIndices: number[]
}

export const WINDOWS_CPU_AFFINITY_MODE_ENV = 'ORCA_WINDOWS_CPU_AFFINITY_MODE'
export const WINDOWS_CPU_AFFINITY_MASK_ENV = 'ORCA_WINDOWS_CPU_AFFINITY_MASK'

const MAX_SINGLE_GROUP_CPUS = 64

export function formatAffinityMaskHex(mask: bigint): string {
  return `0x${mask.toString(16)}`
}

export function affinityMaskToCpuIndices(mask: bigint): number[] {
  const indices: number[] = []
  let bit = 0
  let remaining = mask
  while (remaining > 0n && bit < MAX_SINGLE_GROUP_CPUS) {
    if ((remaining & 1n) !== 0n) {
      indices.push(bit)
    }
    remaining >>= 1n
    bit += 1
  }
  return indices
}

/**
 * Parses either a hex bitmask (`0xFFF000`) or a comma-separated CPU index/range list (`12-23`, `12,14-17`).
 * Returns null on empty, malformed, zero, or out-of-range (>= 64) inputs.
 */
export function parseCpuMaskOrList(input: string | undefined | null): bigint | null {
  if (typeof input !== 'string') {
    return null
  }
  const trimmed = input.trim()
  if (trimmed.length === 0) {
    return null
  }
  if (/^0[xX][0-9a-fA-F]+$/.test(trimmed)) {
    const parsed = BigInt(trimmed)
    const maxMask = (1n << BigInt(MAX_SINGLE_GROUP_CPUS)) - 1n
    return parsed > 0n && parsed <= maxMask ? parsed : null
  }

  let mask = 0n
  const parts = trimmed.split(',')
  for (const rawPart of parts) {
    const part = rawPart.trim()
    if (part.length === 0) {
      return null
    }
    const rangeMatch = /^(\d+)\s*-\s*(\d+)$/.exec(part)
    if (rangeMatch) {
      const start = Number(rangeMatch[1])
      const end = Number(rangeMatch[2])
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        end < start ||
        end >= MAX_SINGLE_GROUP_CPUS
      ) {
        return null
      }
      for (let cpu = start; cpu <= end; cpu += 1) {
        mask |= 1n << BigInt(cpu)
      }
      continue
    }
    if (/^\d+$/.test(part)) {
      const cpu = Number(part)
      if (!Number.isInteger(cpu) || cpu < 0 || cpu >= MAX_SINGLE_GROUP_CPUS) {
        return null
      }
      mask |= 1n << BigInt(cpu)
      continue
    }
    return null
  }
  return mask > 0n ? mask : null
}

function parseHexMask(raw: string): bigint | null {
  if (!/^0[xX][0-9a-fA-F]+$/.test(raw.trim())) {
    return null
  }
  const parsed = BigInt(raw.trim())
  return parsed > 0n ? parsed : null
}

export function normalizeWindowsCpuAffinityMode(raw: unknown): WindowsCpuAffinityMode | undefined {
  if (raw === 'auto-non-ccd0' || raw === 'custom-mask' || raw === 'disabled') {
    return raw
  }
  return undefined
}

export function readWindowsCpuAffinityConfig(
  env: NodeJS.ProcessEnv = process.env,
  settings?: {
    windowsAgentCpuAffinityMode?: WindowsCpuAffinityMode
    windowsAgentCpuAffinityMask?: string
  }
): WindowsCpuAffinityConfig {
  const envMode = normalizeWindowsCpuAffinityMode(env[WINDOWS_CPU_AFFINITY_MODE_ENV]?.trim())
  const envMask = env[WINDOWS_CPU_AFFINITY_MASK_ENV]?.trim()

  if (envMode) {
    return {
      mode: envMode,
      ...(envMask
        ? { customMask: envMask }
        : settings?.windowsAgentCpuAffinityMask
          ? { customMask: settings.windowsAgentCpuAffinityMask }
          : {})
    }
  }
  if (envMask) {
    return { mode: 'custom-mask', customMask: envMask }
  }
  if (settings?.windowsAgentCpuAffinityMode) {
    return {
      mode: settings.windowsAgentCpuAffinityMode,
      ...(settings.windowsAgentCpuAffinityMask
        ? { customMask: settings.windowsAgentCpuAffinityMask }
        : {})
    }
  }
  return { mode: 'auto-non-ccd0' }
}

/**
 * Resolves the effective Windows CPU affinity mask from detected topology and policy config.
 * Degrades safely (mask: null) on single-CCD CPUs, multi-processor-group hosts (>64 logical CPUs),
 * disabled mode, or invalid/empty custom masks.
 */
export function resolveWindowsCpuAffinity(
  topology: WindowsCpuTopology,
  config: WindowsCpuAffinityConfig
): ResolvedWindowsCpuAffinity {
  if (config.mode === 'disabled') {
    return { mode: 'disabled', mask: null, reason: 'disabled', cpuIndices: [] }
  }
  if (topology.groupCount > 1) {
    return {
      mode: config.mode,
      mask: null,
      reason: 'multi-processor-group',
      cpuIndices: []
    }
  }

  const processMask = parseHexMask(topology.processAffinityMask)
  const systemMask = parseHexMask(topology.systemAffinityMask)
  const availableMask = processMask !== null && systemMask !== null ? processMask & systemMask : 0n
  if (availableMask === 0n) {
    return {
      mode: config.mode,
      mask: null,
      reason: 'unavailable-process-mask',
      cpuIndices: []
    }
  }

  if (config.mode === 'custom-mask') {
    const parsed = parseCpuMaskOrList(config.customMask)
    if (parsed === null) {
      return {
        mode: 'custom-mask',
        mask: null,
        reason: 'invalid-custom-mask',
        cpuIndices: []
      }
    }
    const effective = parsed & availableMask
    if (effective === 0n) {
      return {
        mode: 'custom-mask',
        mask: null,
        reason: 'empty-mask-after-intersection',
        cpuIndices: []
      }
    }
    return {
      mode: 'custom-mask',
      mask: formatAffinityMaskHex(effective),
      reason: 'custom-mask',
      cpuIndices: affinityMaskToCpuIndices(effective)
    }
  }

  // auto-non-ccd0: select union of all group-0 L3 cache domains that do not contain logical CPU 0.
  const group0Domains: bigint[] = []
  const seen = new Set<bigint>()
  for (const domain of topology.l3Domains) {
    if (domain.group !== 0) {
      continue
    }
    const mask = parseHexMask(domain.mask)
    if (mask !== null && !seen.has(mask)) {
      seen.add(mask)
      group0Domains.push(mask)
    }
  }

  if (group0Domains.length < 2) {
    return {
      mode: 'auto-non-ccd0',
      mask: null,
      reason: 'single-l3-domain',
      cpuIndices: []
    }
  }

  let nonCcd0Mask = 0n
  for (const domainMask of group0Domains) {
    if ((domainMask & 1n) === 0n) {
      nonCcd0Mask |= domainMask
    }
  }

  const effective = nonCcd0Mask & availableMask
  if (effective === 0n) {
    return {
      mode: 'auto-non-ccd0',
      mask: null,
      reason: 'no-non-ccd0-cpus-available',
      cpuIndices: []
    }
  }

  return {
    mode: 'auto-non-ccd0',
    mask: formatAffinityMaskHex(effective),
    reason: 'auto-non-ccd0',
    cpuIndices: affinityMaskToCpuIndices(effective)
  }
}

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

export function getActiveWindowsAgentAffinityMask(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string | null {
  return resolveActiveWindowsCpuAffinity(env, platform).mask
}
