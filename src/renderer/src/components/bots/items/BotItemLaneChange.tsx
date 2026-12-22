import { useTranslate } from '@/i18n/use-translate'
import type { BotItemEvent } from '../../../../../shared/bots/bot-items'

export function BotItemLaneChange({ data }: { data: BotItemEvent['data'] }): React.JSX.Element {
  const t = useTranslate()
  const label = (id: unknown, name: unknown) =>
    typeof id === 'string' && id ? (
      <span title={id}>{typeof name === 'string' && name ? name : id}</span>
    ) : (
      t('bots.items.originalChat', 'Original chat')
    )
  return (
    <span className="wrap-anywhere">
      {label(data.from, data.fromName)} → {label(data.to, data.toName)}
    </span>
  )
}
