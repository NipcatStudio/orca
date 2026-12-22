import type { WindowsCpuTopology } from '@orca/windows-security'

export type WindowsAffinityHost = {
  topology: WindowsCpuTopology | null
  modeOverride?: string
  maskOverride?: string
}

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

export type WindowsAffinitySettings = {
  windowsAgentCpuAffinityMode?: WindowsCpuAffinityMode
  windowsAgentCpuAffinityMask?: string
}

export function normalizeWindowsAffinitySettings(
  settings?: WindowsAffinitySettings
): WindowsAffinitySettings {
  const mask = settings?.windowsAgentCpuAffinityMask
  return {
    windowsAgentCpuAffinityMode: normalizeWindowsCpuAffinityMode(
      settings?.windowsAgentCpuAffinityMode
    ),
    windowsAgentCpuAffinityMask:
      typeof mask === 'string' && parseCpuMaskOrList(mask) !== null ? mask.trim() : undefined
  }
}

export function applyWindowsAffinityUpdate(updates: WindowsAffinitySettings): void {
  const affinity = normalizeWindowsAffinitySettings(updates)
  if ('windowsAgentCpuAffinityMode' in updates) {
    updates.windowsAgentCpuAffinityMode = affinity.windowsAgentCpuAffinityMode
  }
  if ('windowsAgentCpuAffinityMask' in updates) {
    updates.windowsAgentCpuAffinityMask = affinity.windowsAgentCpuAffinityMask
  }
}

export function readWindowsCpuAffinityConfig(
  env: NodeJS.ProcessEnv = process.env,
  settings?: WindowsAffinitySettings
): WindowsCpuAffinityConfig {
  const envMode = normalizeWindowsCpuAffinityMode(env[WINDOWS_CPU_AFFINITY_MODE_ENV]?.trim())
  const envMask = env[WINDOWS_CPU_AFFINITY_MASK_ENV]?.trim()
  const { windowsAgentCpuAffinityMode: settingsMode, windowsAgentCpuAffinityMask: settingsMask } =
    normalizeWindowsAffinitySettings(settings)
  const customMask = envMask || settingsMask

  if (envMode) {
    return {
      mode: envMode,
      ...(envMode === 'custom-mask' && customMask ? { customMask } : {})
    }
  }
  if (settingsMode) {
    return {
      mode: settingsMode,
      ...(settingsMode === 'custom-mask' && customMask ? { customMask } : {})
    }
  }
  return { mode: 'disabled' }
}

/**
 * Resolves the effective Windows CPU affinity mask from detected topology and policy config.
 * Degrades safely (mask: null) on single-CCD CPUs, multi-processor-group hosts (>64 logical CPUs),
 * disabled mode, small asymmetric L3 islands, or invalid/empty custom masks.
 */
export function resolveWindowsCpuAffinity(
  topology: WindowsCpuTopology,
  config: WindowsCpuAffinityConfig
): ResolvedWindowsCpuAffinity {
  if (config.mode === 'disabled') {
    return { mode: 'disabled', mask: null, reason: 'disabled', cpuIndices: [] }
  }
  if (topology.groupCount > 1) {
    return { mode: config.mode, mask: null, reason: 'multi-processor-group', cpuIndices: [] }
  }

  const processMask = parseHexMask(topology.processAffinityMask)
  const systemMask = parseHexMask(topology.systemAffinityMask)
  const availableMask = processMask !== null && systemMask !== null ? processMask & systemMask : 0n
  if (availableMask === 0n) {
    return { mode: config.mode, mask: null, reason: 'unavailable-process-mask', cpuIndices: [] }
  }

  if (config.mode === 'custom-mask') {
    const parsed = parseCpuMaskOrList(config.customMask)
    if (parsed === null) {
      return { mode: 'custom-mask', mask: null, reason: 'invalid-custom-mask', cpuIndices: [] }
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
    return { mode: 'auto-non-ccd0', mask: null, reason: 'single-l3-domain', cpuIndices: [] }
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
  const cpuIndices = affinityMaskToCpuIndices(effective)
  const minNonCcd0Cores = Math.max(4, Math.floor(topology.totalLogicalProcessors / 4))
  if (cpuIndices.length < minNonCcd0Cores) {
    return {
      mode: 'auto-non-ccd0',
      mask: null,
      reason: 'insufficient-non-ccd0-cores',
      cpuIndices: []
    }
  }
  return {
    mode: 'auto-non-ccd0',
    mask: formatAffinityMaskHex(effective),
    reason: 'auto-non-ccd0',
    cpuIndices
  }
}
