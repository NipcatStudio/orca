import type { Translate } from '@/i18n/use-translate'
import type { Bot } from '../../../../shared/bot-types'

/** "Ana", "Ana or Bo", "Ana, Bo or Cy". */
export function botNames(bots: readonly Bot[], t: Translate): string {
  const names = bots.map((bot) => bot.name)
  const last = names.pop()
  return names.length === 0
    ? (last ?? '')
    : t('bots.groups.items.orNames', '{{names}} or {{last}}', { names: names.join(', '), last })
}
