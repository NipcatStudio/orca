import type { SettingsSearchEntry } from '../../search/settings-search'
import { WINDOWS_AGENT_CPU_SETTINGS_TARGET_ID } from '../../navigation/settings-navigation-types'
import {
  getWindowsAgentCpuDescription,
  getWindowsAgentCpuSearchKeywords,
  getWindowsAgentCpuTitle
} from './windows-agent-cpu-copy'

export const WINDOWS_AGENT_CPU_SEARCH_ENTRY_ID = 'windows-agent-cpu-affinity'

export type WindowsAgentCpuSearchEntry = SettingsSearchEntry & { id: string }

export function getWindowsAgentCpuSearchEntries(): WindowsAgentCpuSearchEntry[] {
  return [
    {
      id: WINDOWS_AGENT_CPU_SEARCH_ENTRY_ID,
      targetSectionId: WINDOWS_AGENT_CPU_SETTINGS_TARGET_ID,
      title: getWindowsAgentCpuTitle(),
      description: getWindowsAgentCpuDescription(),
      keywords: getWindowsAgentCpuSearchKeywords()
    }
  ]
}
