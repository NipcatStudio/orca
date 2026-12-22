import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { setRendererUiLanguage } from '@/i18n/i18n'
import { getSettingsSectionSearchEntries, matchesSettingsSearch } from '../search/settings-search'
import {
  buildSettingsSearchResults,
  rankSettingsSearchResults
} from '../navigation/settings-search-results'
import { WINDOWS_AGENT_CPU_SETTINGS_TARGET_ID } from '../navigation/settings-navigation-types'
import { buildSettingsNavigationMetadata } from '../navigation/build-settings-navigation-metadata'
import { getAgentsPaneSearchEntries } from './agents-search'

type BuildOverrides = {
  isWindows?: boolean
  isLocalWindowsHost?: boolean
  isWebClient?: boolean
  isLocalHostScope?: boolean
}

function buildSections(overrides: BuildOverrides = {}) {
  const isWindows = overrides.isWindows ?? true
  return buildSettingsNavigationMetadata({
    isMac: !isWindows,
    isWindows,
    isLocalWindowsHost: overrides.isLocalWindowsHost ?? isWindows,
    isWebClient: overrides.isWebClient ?? false,
    isLocalHostScope: overrides.isLocalHostScope ?? true,
    repos: []
  })
}

function agentsCpuSearchResults(query: string, overrides: BuildOverrides = {}) {
  const results = buildSettingsSearchResults(buildSections(overrides), () => undefined)
  return rankSettingsSearchResults(query, results).filter(
    (result) =>
      result.section.id === 'agents' && result.targetId === WINDOWS_AGENT_CPU_SETTINGS_TARGET_ID
  )
}

describe('Windows agent CPU affinity settings search', () => {
  it('indexes cpu and ccd with the stable anchor and filters them when excluded', () => {
    for (const query of ['cpu', 'ccd']) {
      const results = agentsCpuSearchResults(query)
      expect(results, query).toHaveLength(1)
      expect(results[0]?.entry.title, query).toBe('Windows agent CPU affinity')
    }

    const visibleEntries = getAgentsPaneSearchEntries({ includeWindowsAgentCpu: true })
    expect(matchesSettingsSearch('cpu', visibleEntries)).toBe(true)
    expect(matchesSettingsSearch('ccd', visibleEntries)).toBe(true)

    const hiddenEntries = getAgentsPaneSearchEntries({ includeWindowsAgentCpu: false })
    expect(matchesSettingsSearch('cpu', hiddenEntries)).toBe(false)
    expect(matchesSettingsSearch('ccd', hiddenEntries)).toBe(false)
  })

  const hiddenCases: [string, BuildOverrides][] = [
    ['remote host scope', { isLocalHostScope: false }],
    ['non-Windows desktop', { isWindows: false, isLocalWindowsHost: false }],
    ['paired web client', { isWebClient: true }]
  ]

  it.each(hiddenCases)('hides the entry for %s', (_label, overrides) => {
    const section = buildSections(overrides).find((entry) => entry.id === 'agents')
    expect(section).toBeDefined()
    if (!section) {
      throw new Error('Agents section missing')
    }
    expect(matchesSettingsSearch('cpu', getSettingsSectionSearchEntries(section))).toBe(false)
    expect(matchesSettingsSearch('ccd', section.searchEntries)).toBe(false)
    expect(agentsCpuSearchResults('cpu', overrides)).toEqual([])
  })
})

describe('Windows agent CPU affinity settings search in Chinese', () => {
  beforeAll(async () => {
    await setRendererUiLanguage('zh')
  })

  afterAll(async () => {
    await setRendererUiLanguage('en')
  })

  it('matches cpu, ccd, and 亲和性', () => {
    for (const query of ['cpu', 'ccd', '亲和性']) {
      const results = agentsCpuSearchResults(query)
      expect(results, query).not.toEqual([])
      expect(results[0]?.targetId, query).toBe(WINDOWS_AGENT_CPU_SETTINGS_TARGET_ID)
    }
  })
})
