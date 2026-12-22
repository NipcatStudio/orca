import { hasAutomationSchedule } from '../automation-event-triggers'
import type { Automation } from './automation-definition'
import type { AutomationRun } from './history/automation-run'

export const DEFAULT_PERIODIC_AUTOMATION_MAX_REUSE_CONTEXT_TOKENS = 120_000
export const AUTOMATION_CONTEXT_FALLBACK_MAX_TURNS = 24
export const AUTOMATION_CONTEXT_FALLBACK_MAX_PAYLOAD_BYTES = 256_000

export type AutomationSessionContextBudget = {
  usedTokens: number | null
  turnCount: number
  totalPayloadBytes: number
  carryoverSummary: string | null
}

export function effectiveAutomationReuseContextThreshold(
  automation: Partial<Pick<Automation, 'maxReuseContextTokens' | 'once' | 'dtstart'>>,
  trigger?: AutomationRun['trigger']
): number {
  if (
    automation.once ||
    trigger === 'event' ||
    typeof automation.dtstart !== 'number' ||
    !hasAutomationSchedule({ dtstart: automation.dtstart })
  ) {
    return 0
  }
  const configured = automation.maxReuseContextTokens
  if (typeof configured === 'number' && Number.isFinite(configured)) {
    return configured <= 0 ? 0 : Math.trunc(configured)
  }
  return DEFAULT_PERIODIC_AUTOMATION_MAX_REUSE_CONTEXT_TOKENS
}

export function shouldRollOverAutomationSessionContext(
  budget: Pick<AutomationSessionContextBudget, 'usedTokens' | 'turnCount' | 'totalPayloadBytes'>,
  threshold: number
): boolean {
  if (threshold <= 0) {
    return false
  }
  return budget.usedTokens !== null
    ? budget.usedTokens >= threshold
    : budget.turnCount >= AUTOMATION_CONTEXT_FALLBACK_MAX_TURNS ||
        budget.totalPayloadBytes >= AUTOMATION_CONTEXT_FALLBACK_MAX_PAYLOAD_BYTES
}
