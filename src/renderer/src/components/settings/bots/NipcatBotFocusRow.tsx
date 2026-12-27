import type { GlobalSettings } from '../../../../../shared/settings/global-settings-types'
import { isNipcatBotFocusEnabled } from '../../../../../shared/nipcat-bot-focus'
import { useTranslate } from '@/i18n/use-translate'
import { SettingsSwitchRow } from '../form-controls/SettingsFormControls'

export function NipcatBotFocusRow({
  settings,
  updateSettings
}: {
  settings: GlobalSettings
  updateSettings: (updates: Partial<GlobalSettings>) => void
}): React.JSX.Element {
  const t = useTranslate()
  const checked = isNipcatBotFocusEnabled(settings)
  return (
    <SettingsSwitchRow
      label={t('nipcat.settings.bots.focus', 'Bot focus mode')}
      description={t(
        'nipcat.settings.bots.focusDescription',
        'Suppress every-5-turn unanswered reminders, isolate Topic Lane active work, deduplicate unchanged worker notes, and narrow Needs you to hard blockers. Turning this off restores native behavior for these rules.'
      )}
      checked={checked}
      onChange={() => updateSettings({ nipcatBotFocusEnabled: !checked })}
    />
  )
}
