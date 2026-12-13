import { translate } from '@/i18n/i18n'
import type { Translate } from '@/i18n/use-translate'
import { PLUGIN_LANGUAGE_PACK_MIN_COVERAGE } from '../../../../../shared/plugins/languages/plugin-language-pack-coverage'
import type { PluginContribution } from './plugin-contributions'

/** A language pack's row detail: how much of the interface it translates, and whether that is enough. */
export function languageDetail(
  coverage: number | undefined,
  t: Translate = translate
): Pick<PluginContribution, 'detail' | 'tone'> {
  const label = t(
    'auto.components.settings.PluginDetailSections.typeLanguagePack',
    'Interface language'
  )
  if (coverage === undefined) {
    return { detail: label, tone: 'default' }
  }
  if (coverage < PLUGIN_LANGUAGE_PACK_MIN_COVERAGE) {
    return {
      detail: t(
        'auto.components.settings.pluginContributions.languageIncomplete',
        '{{value0}}% translated, too incomplete to use as Orca’s language',
        { value0: coverage }
      ),
      tone: 'warning'
    }
  }
  return {
    detail: t(
      'auto.components.settings.pluginContributions.languageCoverage',
      'Interface language · {{value0}}% translated',
      { value0: coverage }
    ),
    tone: 'default'
  }
}
