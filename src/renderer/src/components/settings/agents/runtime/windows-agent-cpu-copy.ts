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
      { key: 'settings.windowsCpu.title', fallback: 'Windows agent CPU affinity' },
      { key: 'settings.windowsCpu.hint', fallback: 'Applies only to new agent sessions.' },
      { key: 'settings.windowsCpu.mode', fallback: 'CPU allocation' },
      { key: 'settings.windowsCpu.mask', fallback: 'CPU mask' },
      { key: 'settings.windowsCpu.auto', fallback: 'Avoid CCD0 (background agents)' }
    ],
    t
  )
}
