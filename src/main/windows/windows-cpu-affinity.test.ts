import { describe, expect, it } from 'vitest'
import type { WindowsCpuTopology } from '@orca/windows-security'
import {
  affinityMaskToCpuIndices,
  detectWindowsCpuTopology,
  getActiveWindowsAgentAffinityMask,
  parseCpuMaskOrList,
  readWindowsCpuAffinityConfig,
  resolveActiveWindowsCpuAffinity,
  resolveWindowsCpuAffinity,
  setConfiguredWindowsCpuAffinity,
  resetWindowsCpuAffinityCacheForTests,
  WINDOWS_CPU_AFFINITY_MASK_ENV,
  WINDOWS_CPU_AFFINITY_MODE_ENV
} from './windows-cpu-affinity'
import {
  applyWindowsProcessAffinityMask,
  isWindowsProcessJobAvailable,
  readWindowsProcessAffinityMask,
  WindowsProcessJob
} from './windows-process-job'
import { installWindowsProcessIsolator } from '../startup/windows-startup/windows-process-isolator'

const RYZEN_9900X_TOPOLOGY: WindowsCpuTopology = {
  groupCount: 1,
  totalLogicalProcessors: 24,
  processAffinityMask: '0xffffff',
  systemAffinityMask: '0xffffff',
  groups: [{ groupIndex: 0, activeProcessorCount: 24, activeProcessorMask: '0xffffff' }],
  l3Domains: [
    { group: 0, mask: '0xfff', processorCount: 12 },
    { group: 0, mask: '0xfff000', processorCount: 12 }
  ]
}

const SINGLE_CCD_TOPOLOGY: WindowsCpuTopology = {
  groupCount: 1,
  totalLogicalProcessors: 16,
  processAffinityMask: '0xffff',
  systemAffinityMask: '0xffff',
  groups: [{ groupIndex: 0, activeProcessorCount: 16, activeProcessorMask: '0xffff' }],
  l3Domains: [{ group: 0, mask: '0xffff', processorCount: 16 }]
}

const MULTI_GROUP_TOPOLOGY: WindowsCpuTopology = {
  groupCount: 2,
  totalLogicalProcessors: 128,
  processAffinityMask: '0xffffffffffffffff',
  systemAffinityMask: '0xffffffffffffffff',
  groups: [
    { groupIndex: 0, activeProcessorCount: 64, activeProcessorMask: '0xffffffffffffffff' },
    { groupIndex: 1, activeProcessorCount: 64, activeProcessorMask: '0xffffffffffffffff' }
  ],
  l3Domains: [
    { group: 0, mask: '0xffffffff', processorCount: 32 },
    { group: 0, mask: '0xffffffff00000000', processorCount: 32 }
  ]
}

describe('parseCpuMaskOrList', () => {
  it('parses hex masks and CPU range lists', () => {
    expect(parseCpuMaskOrList('0xFFF000')).toBe(0xfff000n)
    expect(parseCpuMaskOrList('0xfff000')).toBe(0xfff000n)
    expect(parseCpuMaskOrList('12-23')).toBe(0xfff000n)
    expect(parseCpuMaskOrList('12, 14-15, 23')).toBe(
      (1n << 12n) | (1n << 14n) | (1n << 15n) | (1n << 23n)
    )
    expect(affinityMaskToCpuIndices(0xfff000n)).toEqual([
      12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23
    ])
  })

  it('rejects empty, zero, malformed, or out-of-range inputs', () => {
    expect(parseCpuMaskOrList('')).toBeNull()
    expect(parseCpuMaskOrList('   ')).toBeNull()
    expect(parseCpuMaskOrList('0x0')).toBeNull()
    expect(parseCpuMaskOrList('0xZZZ')).toBeNull()
    expect(parseCpuMaskOrList('23-12')).toBeNull()
    expect(parseCpuMaskOrList('64')).toBeNull()
    expect(parseCpuMaskOrList('12-64')).toBeNull()
    expect(parseCpuMaskOrList('-1')).toBeNull()
    expect(parseCpuMaskOrList('abc')).toBeNull()
  })
})

describe('resolveWindowsCpuAffinity', () => {
  it('keeps high CPU indices unsigned across the 32 and 64 bit boundaries', () => {
    const dual = {
      ...SINGLE_CCD_TOPOLOGY,
      totalLogicalProcessors: 32,
      processAffinityMask: '0xffffffff',
      systemAffinityMask: '0xffffffff',
      groups: [{ groupIndex: 0, activeProcessorCount: 32, activeProcessorMask: '0xffffffff' }],
      l3Domains: [
        ...SINGLE_CCD_TOPOLOGY.l3Domains,
        { group: 0, mask: '0xffff0000', processorCount: 16 }
      ]
    }
    expect(resolveWindowsCpuAffinity(dual, { mode: 'auto-non-ccd0' }).mask).toBe('0xffff0000')
    expect(parseCpuMaskOrList('16-31')).toBe(0xffff0000n)
    expect(parseCpuMaskOrList('31,63')).toBe(0x8000000080000000n)
    expect(parseCpuMaskOrList('0x10000000000000000')).toBeNull()
  })
  it('selects non-CCD0 L3 domains (CPUs 12-23 / 0xfff000) on dual-CCD 9900X', () => {
    const resolved = resolveWindowsCpuAffinity(RYZEN_9900X_TOPOLOGY, { mode: 'auto-non-ccd0' })
    expect(resolved).toEqual({
      mode: 'auto-non-ccd0',
      mask: '0xfff000',
      reason: 'auto-non-ccd0',
      cpuIndices: [12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]
    })
  })

  it('degrades safely on single-CCD CPU', () => {
    const resolved = resolveWindowsCpuAffinity(SINGLE_CCD_TOPOLOGY, { mode: 'auto-non-ccd0' })
    expect(resolved).toEqual({
      mode: 'auto-non-ccd0',
      mask: null,
      reason: 'single-l3-domain',
      cpuIndices: []
    })
  })

  it('degrades safely on multi-processor-group hosts (>64 logical CPUs)', () => {
    const resolved = resolveWindowsCpuAffinity(MULTI_GROUP_TOPOLOGY, { mode: 'auto-non-ccd0' })
    expect(resolved).toEqual({
      mode: 'auto-non-ccd0',
      mask: null,
      reason: 'multi-processor-group',
      cpuIndices: []
    })
  })

  it('supports custom-mask with CPU list and hex mask, intersected with available process mask', () => {
    const listResolved = resolveWindowsCpuAffinity(RYZEN_9900X_TOPOLOGY, {
      mode: 'custom-mask',
      customMask: '12-23'
    })
    expect(listResolved.mask).toBe('0xfff000')
    expect(listResolved.reason).toBe('custom-mask')

    const intersected = resolveWindowsCpuAffinity(
      { ...RYZEN_9900X_TOPOLOGY, processAffinityMask: '0x00ffff' },
      { mode: 'custom-mask', customMask: '0xfff000' }
    )
    expect(intersected.mask).toBe('0xf000')
    expect(intersected.cpuIndices).toEqual([12, 13, 14, 15])
  })

  it('degrades safely on invalid custom mask or empty intersection', () => {
    const invalid = resolveWindowsCpuAffinity(RYZEN_9900X_TOPOLOGY, {
      mode: 'custom-mask',
      customMask: 'not-a-mask'
    })
    expect(invalid).toEqual({
      mode: 'custom-mask',
      mask: null,
      reason: 'invalid-custom-mask',
      cpuIndices: []
    })

    const empty = resolveWindowsCpuAffinity(
      { ...RYZEN_9900X_TOPOLOGY, processAffinityMask: '0xfff' },
      { mode: 'custom-mask', customMask: '12-23' }
    )
    expect(empty).toEqual({
      mode: 'custom-mask',
      mask: null,
      reason: 'empty-mask-after-intersection',
      cpuIndices: []
    })
  })

  it('returns null mask in disabled mode', () => {
    const resolved = resolveWindowsCpuAffinity(RYZEN_9900X_TOPOLOGY, { mode: 'disabled' })
    expect(resolved).toEqual({
      mode: 'disabled',
      mask: null,
      reason: 'disabled',
      cpuIndices: []
    })
  })

  it('degrades safely when non-CCD0 L3 island has too few logical cores (P2-1)', () => {
    const asymmetricTopology: WindowsCpuTopology = {
      groupCount: 1,
      totalLogicalProcessors: 16,
      processAffinityMask: '0xffff',
      systemAffinityMask: '0xffff',
      groups: [{ groupIndex: 0, activeProcessorCount: 16, activeProcessorMask: '0xffff' }],
      l3Domains: [
        { group: 0, mask: '0x3fff', processorCount: 14 },
        { group: 0, mask: '0xc000', processorCount: 2 }
      ]
    }
    const resolved = resolveWindowsCpuAffinity(asymmetricTopology, { mode: 'auto-non-ccd0' })
    expect(resolved).toEqual({
      mode: 'auto-non-ccd0',
      mask: null,
      reason: 'insufficient-non-ccd0-cores',
      cpuIndices: []
    })
  })
})

describe('GlobalSettings CPU affinity sync', () => {
  it('applies configured settings and supports explicit disabled mode', () => {
    resetWindowsCpuAffinityCacheForTests()
    setConfiguredWindowsCpuAffinity({ windowsAgentCpuAffinityMode: 'disabled' })
    expect(resolveActiveWindowsCpuAffinity({}, 'win32')).toEqual({
      mode: 'disabled',
      mask: null,
      reason: 'disabled',
      cpuIndices: []
    })
    expect(getActiveWindowsAgentAffinityMask({}, 'win32')).toBeNull()
    resetWindowsCpuAffinityCacheForTests()
  })
})

describe('readWindowsCpuAffinityConfig', () => {
  it('defaults to disabled and ignores leftover masks when mode is undefined', () => {
    expect(readWindowsCpuAffinityConfig({})).toEqual({ mode: 'disabled' })
    expect(readWindowsCpuAffinityConfig({ [WINDOWS_CPU_AFFINITY_MASK_ENV]: '12-23' })).toEqual({
      mode: 'disabled'
    })
    expect(readWindowsCpuAffinityConfig({}, { windowsAgentCpuAffinityMask: '12-23' })).toEqual({
      mode: 'disabled'
    })
  })

  it('prioritizes explicit env mode over settings and only carries custom masks in custom-mask mode', () => {
    expect(
      readWindowsCpuAffinityConfig(
        {
          [WINDOWS_CPU_AFFINITY_MODE_ENV]: 'custom-mask',
          [WINDOWS_CPU_AFFINITY_MASK_ENV]: '12-23'
        },
        { windowsAgentCpuAffinityMode: 'disabled' }
      )
    ).toEqual({ mode: 'custom-mask', customMask: '12-23' })
    expect(
      readWindowsCpuAffinityConfig(
        { [WINDOWS_CPU_AFFINITY_MODE_ENV]: 'disabled' },
        { windowsAgentCpuAffinityMode: 'custom-mask', windowsAgentCpuAffinityMask: '12-23' }
      )
    ).toEqual({ mode: 'disabled' })
    expect(
      readWindowsCpuAffinityConfig(
        {},
        { windowsAgentCpuAffinityMode: 'custom-mask', windowsAgentCpuAffinityMask: '12-23' }
      )
    ).toEqual({ mode: 'custom-mask', customMask: '12-23' })
  })
})

describe('non-Windows platform degradation', () => {
  it.each(['darwin', 'linux'] as const)(
    'degrades safely to no-op on %s without throwing',
    (platform) => {
      expect(detectWindowsCpuTopology(platform)).toBeNull()
      expect(resolveActiveWindowsCpuAffinity({}, platform)).toEqual({
        mode: 'disabled',
        mask: null,
        reason: 'non-windows',
        cpuIndices: []
      })
      expect(getActiveWindowsAgentAffinityMask({}, platform)).toBeNull()
      expect(isWindowsProcessJobAvailable(platform)).toBe(false)
      expect(WindowsProcessJob.create({}, platform)).toBeNull()
      expect(applyWindowsProcessAffinityMask(1234, '0xfff000', platform)).toBe(false)
      expect(readWindowsProcessAffinityMask(undefined, platform)).toBeNull()
      expect(installWindowsProcessIsolator(platform)).toBe(false)
    }
  )
})
