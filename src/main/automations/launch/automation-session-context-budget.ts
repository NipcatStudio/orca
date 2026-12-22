import type { AutomationSessionContextBudget } from '../../../shared/automations/automation-context-budget-policy'
import { readJournalDatabaseViaWorker } from '../../native-chat/agent-session-journal/journal-sql-automation-reads'

export * from '../../../shared/automations/automation-context-budget-policy'

const EMPTY: AutomationSessionContextBudget = {
  usedTokens: null,
  turnCount: 0,
  totalPayloadBytes: 0,
  carryoverSummary: null
}

export async function tryReadAutomationSessionContextBudget(
  stateDirectory: string | null | undefined,
  sessionId: string
): Promise<{ ok: true; budget: AutomationSessionContextBudget } | { ok: false }> {
  try {
    const result = await readJournalDatabaseViaWorker(stateDirectory, {
      kind: 'automation-context-budget',
      sessionId
    })
    if (!result || result.kind !== 'automation-context-budget') {
      return { ok: false }
    }
    return { ok: true, budget: result.budget }
  } catch {
    return { ok: false }
  }
}

export async function readAutomationSessionContextBudget(
  stateDirectory: string | null | undefined,
  sessionId: string
): Promise<AutomationSessionContextBudget> {
  const res = await tryReadAutomationSessionContextBudget(stateDirectory, sessionId)
  return res.ok ? res.budget : EMPTY
}
