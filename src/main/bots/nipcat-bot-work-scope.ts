import { createChatOrcaSessionIdResolver } from '../runtime/orchestration/addressing/session-lineage/canonical-orca-session-id'
import type { BotWorkRow } from './work/bot-work-store'

/** Filters live bot work rows before worker/host hydration so unrelated Topic Lanes incur zero RPCs. */
export function filterNipcatWorkRows(
  rows: readonly BotWorkRow[],
  sourceChatIds?: ReadonlySet<string>
): readonly BotWorkRow[] {
  if (!sourceChatIds) {
    return rows
  }
  if (sourceChatIds.size === 0) {
    return []
  }
  const resolveRoot = createChatOrcaSessionIdResolver()
  const roots = new Set<string>()
  for (const chatId of sourceChatIds) {
    roots.add(resolveRoot(chatId))
  }
  return rows.filter(
    (row) => row.address.source === 'chat' && roots.has(resolveRoot(row.address.externalId))
  )
}
