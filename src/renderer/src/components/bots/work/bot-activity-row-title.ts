import { translate } from '@/i18n/i18n'
import type { BotSessionActivityRow } from '../../../../../shared/bots/work/bot-activity-model'
import { connectorSourceName } from '../../../../../shared/connectors/external-conversation-link'

/** What an Activity row is called: a worker's task, a run's automation or a thread's title. */
export function botActivityRowTitle(row: BotSessionActivityRow): string {
  switch (row.kind) {
    case 'worker':
      return row.title || translate('bots.activity.worker', 'Worker')
    case 'run':
      return row.automationName
    case 'thread':
      return (
        row.title ||
        translate('bots.activity.thread', '{{source}} thread', {
          source: connectorSourceName(row.source)
        })
      )
  }
}
