import type { HeldRunMail } from '../../db/messages/dispatch-read-mail'
import type { WorkerGone, WorkerRest } from './worker-presence-report'
import type { WorkerTurnStop } from './worker-turn-stop-report'

export type RestReport = WorkerRest | (WorkerGone & Pick<WorkerTurnStop, 'settled'>)
export type StoredRest = RestReport & {
  legacyStopKey: string
  legacyReportId?: string
  heldRunMail?: HeldRunMail
}

export function parseRest(report: string): StoredRest | null {
  try {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only observeWorker writes this column, from a StoredRest.
    const rest = JSON.parse(report) as StoredRest
    return typeof rest?.from === 'string' && typeof rest.reason === 'string' ? rest : null
  } catch {
    return null
  }
}
