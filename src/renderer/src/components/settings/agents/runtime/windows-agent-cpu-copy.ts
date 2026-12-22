import { translate } from '@/i18n/i18n'
import type { Translate } from '@/i18n/use-translate'
import { searchKeywords } from '../../search/settings-search-keywords'

export function getWindowsAgentCpuTitle(t: Translate = translate): string {
  return t('settings.windowsCpu.title', 'Windows agent CPU affinity')
}

export function getWindowsAgentCpuDescription(t: Translate = translate): string {
  return t('settings.windowsCpu.hint', 'Applies only to new agent sessions.')
}

export function getWindowsAgentCpuSearchKeywords(t?: Translate): string[] {
  return searchKeywords(
    [
      ['settings.windowsCpu.title', 'Windows agent CPU affinity'],
      ['settings.windowsCpu.hint', 'Applies only to new agent sessions.'],
      ['settings.windowsCpu.mode', 'CPU allocation'],
      ['settings.windowsCpu.mask', 'CPU mask'],
      ['settings.windowsCpu.auto', 'Avoid CCD0 (background agents)']
    ],
    t
  )
}
